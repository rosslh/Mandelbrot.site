import * as L from "leaflet";
import { effect, signal } from "@preact/signals";
import throttle from "lodash/throttle";
import { Pool } from "threads";
import MandelbrotLayer from "./MandelbrotLayer";
import { QueuedTask } from "threads/dist/master/pool-types";
import ImageSaver from "./ImageSaver";
import ZoomAnimator from "./ZoomAnimator";
import PointTooltip from "./PointTooltip";
import RegionRenderer from "./RegionRenderer";
import TileCache, { buildPaletteCdf, CachedTile } from "./TileCache";
import {
  buildShareUrl,
  coloringOptions,
  homeView,
  isFixedPaletteMethod,
  isUpscaled,
  MandelbrotConfig,
} from "./config";
import { ConfigStore } from "./state/configStore";
import { displayDensity } from "./state/displayDensity";
import {
  CalculateRequest,
  RecolorResponse,
  TaskThread,
  TileRect,
  TileRenderPayload,
  WorkerRequest,
} from "./protocol";
import {
  decimalDigitsForZoom,
  offsetCoordinate,
  roundDecimalString,
  scaledDifference,
} from "./highPrecision";
import { drawTierOverlay } from "./tierOverlay";
import { gpuLimit, prefersGpu } from "./gpuSupport";
import { gpuFailureInjection } from "./state/gpuPreference";

// Stays below the renderer setting until the setting is changed again.
const GPU_STOPPED_STATUS = "GPU stopped responding";

type QueuedTileTask = {
  id: string;
  position: L.Coords;
  task: QueuedTask<TaskThread, void>;
};

type MapWithResetView = L.Map & {
  _resetView: (center: L.LatLng | [number, number], zoom: number) => void;
};

export type TilePosition = {
  x: number;
  y: number;
};

// Leaflet's internal math is f64, which runs out of precision around zoom 30.
// To zoom deeper, the world origin is periodically re-anchored to the current
// view center (tracked as an arbitrary-precision decimal string) and Leaflet's
// own zoom is reset to a small value; `zoomOffset` accumulates the difference.
// The effective zoom is `leafletZoom + zoomOffset` and is unbounded.
const MAX_LEAFLET_ZOOM = 26;
// Effective zoom where the wasm switches from the direct f64 loop to
// perturbation at the standard tile resolution (MIN_DIRECT_PIXEL_SPACING in
// mandelbrot/src/perturbation.rs; supersampled tiles switch a level or two
// earlier); used only to decide whether pool spawn should warm the
// perturbation kernel.
const DEEP_ZOOM_THRESHOLD = 46;
// Effective zoom where perturbation switches from f64 deltas to the hybrid
// float-exp kernel (FLOAT_EXP_THRESHOLD in mandelbrot/src/perturbation.rs);
// used only to pick the right spawn warmup.
const FLOAT_EXP_THRESHOLD = 250;
const MIN_LEAFLET_ZOOM_WITH_OFFSET = 8;
const REBASED_LEAFLET_ZOOM = 12;

// Size the tile-render pool to leave one logical core free. An unsized
// `threads` Pool defaults to `navigator.hardwareConcurrency` and pins every
// core at 100% while rendering, starving the rest of the system (video decode
// in other tabs stutters, fans spin up). Reserving a core keeps the OS
// scheduler able to service other work at a negligible cost to render latency.
function renderPoolSize(): number {
  const cores = navigator.hardwareConcurrency || 4;
  return Math.max(1, cores - 1);
}

// Duration of the opacity crossfade that eases freshly recolored tiles in
// over the old palette instead of swapping them abruptly.
const RECOLOR_FADE_MS = 220;

// A tile's freshly computed pixels, ready to be faded in over its canvas.
type TileRepaint = { tile: CachedTile; imageData: ImageData };

class MandelbrotMap extends L.Map {
  mandelbrotLayer: MandelbrotLayer;
  mapId: string;
  store: ConfigStore;
  initialConfig: Readonly<MandelbrotConfig>;
  config: MandelbrotConfig;
  pool: Pool<TaskThread>;
  // Worker count of the current pool, for consumers that size their own
  // concurrency to it (the zoom animator's frame pipeline).
  poolSize: number;
  // Resolves once every worker in the current pool has spawned and finished
  // its warmup renders; the tile layer holds the initial batch until then
  // (see queueTileGeneration).
  poolSpawned: Promise<void>;
  // Whether the current pool was spawned for a view the power-2 direct f64
  // kernel renders (no deep or multibrot warmup). Only that kernel is cheap
  // enough per iteration for the tile layer to skip the tier-up grace on
  // light views; perturbation, float-exp and multibrot kernels cost 14-100x
  // more per iteration.
  poolRendersDirectQuadratic = false;
  regionRenderer: RegionRenderer;
  imageSaver: ImageSaver;
  zoomAnimator: ZoomAnimator;
  pointTooltip: PointTooltip;
  // The navigator panel's engine. Structurally typed: the map only ever
  // notifies it to re-render after a settings change.
  navigatorPanel: { refresh(): void } | null;
  queuedTileTasks: QueuedTileTask[] = [];
  origin: { re: string; im: string };
  // Reactive mirror of the deep-zoom offset, for UI computeds (the location
  // reset button's visibility compares views exactly whenever the offset is
  // nonzero, so it must react to origin rebases). Engine code keeps reading
  // and writing the plain `zoomOffset` accessor, which peeks — reads from
  // inside a component effect must not subscribe it to every rebase.
  readonly zoomOffsetSignal = signal(0);
  // Resolves once initializeMap has finished: pool spawned, layers added,
  // and the initial view set. The UI mounts against a fully-initialized map.
  ready: Promise<void>;
  // Registered by the palette-histogram panel when it mounts. The recolor
  // appliers poke it directly (like the navigator panel) so its palette
  // strip and bound markers track every repaint trigger, including CDF
  // rebuilds that change no config signal.
  paletteHistogram: { update(): void } | null = null;
  tileCache = new TileCache();
  // The viewport-global equalization table for histogram coloring, or null
  // for the linear mapping. Built from the visible escape-value distribution
  // over the current palette window (rebuildPaletteCdf) and passed to every
  // tile render and recolor, so the two stay byte-identical and tiles share
  // one mapping (no seams). Signal-backed so UI that shows the on-screen
  // mapping elsewhere (the save dialog's preview) can follow rebuilds, which
  // change no config signal; replaced only when its contents change.
  readonly paletteCdfSignal = signal<Float32Array | null>(null);
  // What the renderer setting is doing about the current view, shown below it.
  readonly rendererStatusSignal = signal("");
  // Whether the GPU is to draw the current view.
  private viewDrawsOnGpu = false;
  // Increments whenever a recolor pass or full re-render starts, so stale
  // in-flight recolor results are dropped instead of painting mixed palettes.
  private recolorGeneration = 0;
  // Increments whenever the render parameters change (a refresh, an
  // iteration-cap edit): tiles requested under an older generation still
  // paint, but their escape data describes superseded settings and must not
  // enter the cache, where it would skew palette detection.
  renderGeneration = 0;
  // Drives the loading spinner beneath the zoom control: visible while the
  // layer is rendering tiles or any recolor pass is repainting them.
  private loadingSpinner: HTMLElement | null = null;
  private layerLoading = false;
  private activeRecolorPasses = 0;
  // Minibrot-center searches in flight (alt+shift+click), which also keep
  // the spinner up: a deep, high-period search can take a moment.
  private activeNucleusSearches = 0;
  // Bumped whenever the view starts changing, so a nucleus search that
  // finishes after the user has moved on does not yank the view back.
  private viewChangeCount = 0;

  constructor({ htmlId, store }: { htmlId: string; store: ConfigStore }) {
    super(htmlId, {
      attributionControl: false,
      maxZoom: 60,
      zoomAnimationThreshold: 60,
      // Leaflet's stand-in for taps and long presses, from before mobile
      // Safari sent its own clicks. It would double them now, and
      // PointTooltip handles long presses.
      tap: false,
      center: [0, 0],
    });

    this.ready = this.initializeMap(htmlId, store);
  }

  get zoomOffset(): number {
    return this.zoomOffsetSignal.peek();
  }

  set zoomOffset(value: number) {
    this.zoomOffsetSignal.value = value;
  }

  private async initializeMap(htmlId: string, store: ConfigStore) {
    this.mapId = htmlId;
    this.store = store;
    this.initialConfig = store.initial;
    // The store's facade over the settings signals; every existing
    // `this.config.foo` read and write works unchanged on top of it.
    this.config = store.config;
    this.origin = { re: this.initialConfig.re, im: this.initialConfig.im };
    this.zoomOffset = 0;
    // Any share-URL parameters were applied to the store before this map was
    // constructed — and so before the pool spawns or any tile is requested:
    // the spawn warmups are chosen by the view's depth and power, and the
    // first (and only) tile batch should be the target view.
    await this.createPool();
    this.regionRenderer = new RegionRenderer(this);
    this.mandelbrotLayer = new MandelbrotLayer().addTo(this);
    this.applyUpscalingStyle();
    this.addLoadingSpinnerControl();
    this.imageSaver = new ImageSaver(this);
    this.zoomAnimator = new ZoomAnimator(this);
    this.pointTooltip = new PointTooltip(this);
    // The navigator panel and palette histogram register themselves when
    // their components mount (after this method resolves).
    this.navigatorPanel = null;

    // Anchor the world origin at the target coordinates (latLng (0, 0), the
    // center of Leaflet's tile universe) and set the initial view; for a
    // plain load this.config still holds the defaults.
    this.goToCoordinates(this.config.re, this.config.im, this.config.zoom);
    this.setupEventListeners();
    // The initial setView fired before the listeners above existed, so
    // publish the starting view into the settings signals once.
    this.publishViewState();
  }

  /** Keeps the map's "hard-pixels" class, which stops the browser blending
   * the tiles it scales up, in step with the settings and the display. At
   * native and above it stays off: unblended downscaling would throw away
   * the extra samples that anti-alias the picture. */
  private applyUpscalingStyle() {
    const { smoothUpscaling, supersampling } = this.store.signals;
    effect(() => {
      void displayDensity().value;
      this.getContainer().classList.toggle(
        "hard-pixels",
        !smoothUpscaling.value && isUpscaled(supersampling.value),
      );
    });
  }

  /** Adds the spinner to the same corner as the zoom control (after it, so
   * it stacks beneath) and hides/shows it with the loading state. */
  private addLoadingSpinnerControl() {
    const SpinnerControl = L.Control.extend({
      onAdd: () => L.DomUtil.create("div", "tile-loading-spinner"),
    });
    const control = new SpinnerControl({ position: "topleft" }).addTo(this);
    this.loadingSpinner = control.getContainer() ?? null;
  }

  private updateLoadingSpinner() {
    this.loadingSpinner?.classList.toggle(
      "visible",
      this.layerLoading ||
        this.activeRecolorPasses > 0 ||
        this.activeNucleusSearches > 0,
    );
  }

  private setupEventListeners() {
    this.on("drag", () => this.mandelbrotLayer.debounceTileGeneration.flush());
    this.on("click", this.handleMapClick);
    this.on("movestart zoomstart viewreset", () => {
      this.viewChangeCount += 1;
    });
    // Alt+shift+click centers on a minibrot. Shift alone arms Leaflet's box
    // zoom on mousedown (and any jitter before mouseup would zoom into a
    // few-pixel box), so keep that mousedown from reaching the map's drag
    // and box-zoom handlers; the click itself still fires.
    this.getContainer().addEventListener(
      "mousedown",
      (event) => {
        if (event.altKey && event.shiftKey) {
          event.stopPropagation();
        }
      },
      true,
    );
    this.on("load moveend zoomend viewreset resize", this.publishViewState);
    this.on("move", this.publishViewState);
    // Apply the auto-fitted palette range at zoom boundaries: the new zoom's
    // tiles all render from scratch anyway, so the update costs nothing.
    this.on("zoomstart", () => {
      // A recolor pass fitted to the outgoing zoom must not keep painting
      // the retained tiles shown during the transition.
      this.recolorGeneration += 1;
      this.applyDetectedPaletteRange();
    });
    this.on("zoomend", () => {
      this.cancelTileTasksOnWrongZoom();
      this.rebaseOriginIfNeeded();
      this.updateRendererStatus();
      this.publishViewState();
    });
    // The fit follows the viewport, so a pan settle can shift the detected
    // range even when no tile loads or unloads. Pans that do load tiles are
    // skipped here (applyDetectedPaletteRange refuses mid-load fits) and
    // handled by the layer's load handler instead.
    this.on("moveend", () => {
      if (this.applyDetectedPaletteRange()) {
        this.recolorVisibleTiles();
      }
    });
    // Keep the cache to Leaflet's loaded tile set; palette detection
    // further clips it to the pixels actually on screen.
    this.mandelbrotLayer.on("tileunload", (event: L.TileEvent) => {
      this.tileCache.remove(event.coords);
    });
    this.mandelbrotLayer.on("loading", () => {
      this.layerLoading = true;
      this.updateLoadingSpinner();
      this.updateRendererStatus();
    });
    // Fires once every visible tile has finished rendering: fit the palette
    // to the complete view in one step.
    this.mandelbrotLayer.on("load", () => {
      this.layerLoading = false;
      // May start a recolor pass, which keeps the spinner up until the
      // repaint lands.
      this.handleTilesLoaded();
      this.updateLoadingSpinner();
      this.updateRendererStatus();
    });
    // The initial render kicks off before these listeners attach, so its
    // "loading" event has already fired; seed the state instead.
    this.layerLoading = this.mandelbrotLayer.isLoading();
    this.updateLoadingSpinner();
    this.updateRendererStatus();

    this.setupModifierCursor();
  }

  /** Shows a crosshair cursor while any shortcut modifier is held over the
   * map: shift (zoom box), alt/option (center point), and ctrl (inspect
   * point) all target an exact point or region. */
  private setupModifierCursor() {
    const update = (event: KeyboardEvent | MouseEvent) => {
      this.getContainer().classList.toggle(
        "crosshair-cursor",
        event.shiftKey || event.altKey || event.ctrlKey,
      );
    };
    this.on("mousemove", (event: L.LeafletMouseEvent) =>
      update(event.originalEvent),
    );
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    // Modifier state is no longer observable after a focus loss.
    window.addEventListener("blur", () =>
      this.getContainer().classList.remove("crosshair-cursor"),
    );
  }

  get effectiveZoom(): number {
    return this.getZoom() + this.zoomOffset;
  }

  /** The offset of a tile coordinate from the world origin, before the
   * additional 2^-zoomOffset deep-zoom scaling. */
  tileCoordinateOffset(value: number, zoom: number): number {
    const scaleFactor = this.mandelbrotLayer.getTileSize().x / 128;
    return (value / 2 ** (zoom - 2)) * scaleFactor - 4;
  }

  /** The tile coordinate at `zoom` whose `tileCoordinateOffset` is the given
   * offset from the world origin — the inverse mapping, for callers that pin
   * a region in complex-plane units (like the minimap's fixed window) and
   * need its tile-space bounds. */
  tileCoordinateForOffset(offset: number, zoom: number): number {
    const scaleFactor = this.mandelbrotLayer.getTileSize().x / 128;
    return ((offset + 4) / scaleFactor) * 2 ** (zoom - 2);
  }

  latLngToTilePosition(latLng: L.LatLng, z: number): TilePosition {
    const point = this.project(latLng, z).unscaleBy(
      this.mandelbrotLayer.getTileSize(),
    );

    return { x: point.x, y: point.y };
  }

  /** The complex-plane coordinates of a map location as arbitrary-precision
   * decimal strings. */
  coordinatesAtLatLng(latLng: L.LatLng): { re: string; im: string } {
    const zoom = this.getZoom();
    const position = this.latLngToTilePosition(latLng, zoom);
    const digits = decimalDigitsForZoom(this.effectiveZoom);

    return {
      re: offsetCoordinate(
        this.origin.re,
        this.tileCoordinateOffset(position.x, zoom),
        this.zoomOffset,
        digits,
      ),
      im: offsetCoordinate(
        this.origin.im,
        -this.tileCoordinateOffset(position.y, zoom),
        this.zoomOffset,
        digits,
      ),
    };
  }

  /** The current view center as arbitrary-precision decimal strings. */
  currentCenterCoordinates(): { re: string; im: string } {
    return this.coordinatesAtLatLng(this.getCenter());
  }

  /** The complex-plane offset of a map location from the view center, as
   * ordinary floats. `tileCoordinateOffset` is affine, so the difference of
   * two offsets is exact in f64 even where the absolute coordinates need
   * arbitrary precision; the shared `2^-zoomOffset` deep-zoom scale is
   * returned separately (as `zoomOffset`) so a caller can render the tiny
   * value in scientific notation without underflowing f64. */
  offsetFromCenterAtLatLng(latLng: L.LatLng): {
    re: number;
    im: number;
    zoomOffset: number;
  } {
    const zoom = this.getZoom();
    const cursor = this.latLngToTilePosition(latLng, zoom);
    const center = this.latLngToTilePosition(this.getCenter(), zoom);

    return {
      re:
        this.tileCoordinateOffset(cursor.x, zoom) -
        this.tileCoordinateOffset(center.x, zoom),
      im:
        this.tileCoordinateOffset(center.y, zoom) -
        this.tileCoordinateOffset(cursor.y, zoom),
      zoomOffset: this.zoomOffset,
    };
  }

  /** The absolute complex coordinate of a map location as ordinary f64. Only
   * meaningful at shallow zoom (where `zoomOffset` is 0 and the origin fits in
   * f64); deep-zoom callers must use the arbitrary-precision
   * `coordinatesAtLatLng`. Used by the Julia panel, whose parameter `c` is an
   * f64 pair. */
  complexAtLatLngFloat(latLng: L.LatLng): { re: number; im: number } {
    const zoom = this.getZoom();
    const position = this.latLngToTilePosition(latLng, zoom);
    const scale = 2 ** -this.zoomOffset;
    return {
      re:
        Number(this.origin.re) +
        this.tileCoordinateOffset(position.x, zoom) * scale,
      im:
        Number(this.origin.im) -
        this.tileCoordinateOffset(position.y, zoom) * scale,
    };
  }

  get paletteCdf(): Float32Array | null {
    return this.paletteCdfSignal.peek();
  }

  private set paletteCdf(cdf: Float32Array | null) {
    this.paletteCdfSignal.value = cdf;
  }

  public get mapBoundsInTileSpace(): TileRect {
    const zoom = this.getZoom();
    const bounds = this.getBounds();
    const southWest = this.latLngToTilePosition(bounds.getSouthWest(), zoom);
    const northEast = this.latLngToTilePosition(bounds.getNorthEast(), zoom);

    return {
      xMin: southWest.x,
      xMax: northEast.x,
      yMin: northEast.y,
      yMax: southWest.y,
      zoom,
    };
  }

  /** Fits the palette mapping to the visible pixels: in auto palette mode
   * the window bounds (center-weighted detected range) are applied to the
   * config and inputs, and under histogram coloring the equalization CDF is
   * rebuilt over the (possibly updated) window in both auto and manual
   * window modes — a pan changes the visible distribution, and with it the
   * CDF, even when the bounds are the user's. Only fits from a settled view:
   * while tiles are still rendering the cache is a biased sample
   * (fast-escaping exterior tiles land first), so mid-load callers keep the
   * last settled fit and the load handler — which runs after the loading
   * flag clears — applies the complete one. Returns whether anything the
   * coloring depends on (bounds or CDF) changed, so callers know a recolor
   * is needed even when the bounds alone didn't move. */
  applyDetectedPaletteRange(): boolean {
    if (this.layerLoading) {
      return false;
    }

    let changed = false;

    if (this.config.paletteAutoFit) {
      const range = this.tileCache.detectedRange(this.mapBoundsInTileSpace);
      if (range) {
        changed =
          this.config.paletteMinIter !== range.min ||
          this.config.paletteMaxIter !== range.max;

        this.config.paletteMinIter = range.min;
        this.config.paletteMaxIter = range.max;
        if (changed) {
          // The histogram's bound markers track the config, so the fit
          // moving the bounds must repaint them. Optional-chained: the fit
          // can run before the histogram's component mounts.
          this.paletteHistogram?.update();
        }
      }
    }

    return this.rebuildPaletteCdf() || changed;
  }

  /** Rebuilds the viewport-global equalization CDF from the visible
   * histogram and the current palette window, blended toward the identity by
   * the color-mapping slider (histogramColoring); cleared at strength 0 (fully
   * linear) and in the fixed-palette render modes (which ignore the window).
   * With no visible histogram to build from (all tiles interior, or none
   * reporting — e.g. right after leaving a fixed-palette mode) the previous
   * table is kept as the provisional mapping, exactly like the window bounds
   * are. Returns whether the table changed, which requires a recolor even
   * when the window bounds didn't move. */
  private rebuildPaletteCdf(): boolean {
    if (
      this.config.histogramColoring <= 0 ||
      isFixedPaletteMethod(this.config)
    ) {
      const changed = this.paletteCdf !== null;
      this.paletteCdf = null;
      return changed;
    }

    const stats = this.tileCache.viewStats(this.mapBoundsInTileSpace);
    if (!stats) {
      return false;
    }

    const cdf = buildPaletteCdf(
      stats,
      {
        min: this.config.paletteMinIter,
        max: this.config.paletteMaxIter,
      },
      this.config.histogramColoring / 100,
    );

    const previous = this.paletteCdf;
    const unchanged =
      (cdf === null && previous === null) ||
      (cdf !== null &&
        previous !== null &&
        cdf.length === previous.length &&
        cdf.every((entry, index) => entry === previous[index]));

    if (!unchanged) {
      this.paletteCdf = cdf;
    }
    return !unchanged;
  }

  /** Draws the precision-tier diagnostics overlay (issue #50) on a tile
   * canvas, when the overlay toggle is on. A no-op otherwise, so it can be
   * called unconditionally after any tile paint. */
  private paintTierOverlay(canvas: HTMLCanvasElement, tier: number) {
    if (this.config.showTierOverlay) {
      drawTierOverlay(canvas, tier);
    }
  }

  /** Applies a toggle of the tier overlay to the on-screen tiles without
   * re-rendering: turning it on draws the overlay on each cached tile;
   * turning it off recolors the tiles from their cached escape values (an
   * in-place repaint that clears the overlay along with restoring the exact
   * pixels). Tiles still rendering pick up the new state when they land
   * (MandelbrotLayer reads the flag at paint time). */
  applyTierOverlayToggle() {
    if (this.config.showTierOverlay) {
      for (const tile of this.tileCache.tilesAtZoom(this.getZoom())) {
        drawTierOverlay(tile.canvas, tile.tier);
      }
    } else {
      // Recoloring repaints each tile from its escape values, overwriting the
      // overlay-tinted border and badge with clean pixels.
      this.recolorVisibleTiles();
    }
  }

  /** Recolors every cached on-screen tile in place with the current color
   * and palette settings — an O(pixels) pass over the cached escape values,
   * with no escape-time recomputation. */
  private async recolorVisibleTiles(): Promise<void> {
    const generation = ++this.recolorGeneration;
    const tiles = this.tileCache.tilesAtZoom(this.getZoom());

    this.activeRecolorPasses += 1;
    this.updateLoadingSpinner();
    try {
      await this.recolorTiles(tiles, generation);
    } finally {
      this.activeRecolorPasses -= 1;
      this.updateLoadingSpinner();
    }
  }

  private async recolorTiles(
    tiles: CachedTile[],
    generation: number,
  ): Promise<void> {
    // Compute every tile's new pixels before painting anything, so all tiles
    // fade to the new palette in one synchronized pass instead of popping
    // one by one as their worker results land.
    const repaints = await Promise.all(
      tiles.map(async (tile): Promise<TileRepaint | null> => {
        const request: WorkerRequest = {
          type: "recolor",
          payload: {
            values: tile.values,
            coloring: coloringOptions(this.config, this.paletteCdf),
          },
        };

        try {
          const image = (await this.pool.queue((worker) =>
            worker(request),
          )) as RecolorResponse;

          return {
            tile,
            imageData: new ImageData(
              Uint8ClampedArray.from(image),
              tile.width,
              tile.height,
            ),
          };
        } catch {
          // The pool was terminated by a full re-render, which repaints
          // every tile anyway.
          return null;
        }
      }),
    );

    // A newer recolor pass or a full re-render supersedes this result.
    if (generation !== this.recolorGeneration) {
      return;
    }

    await this.crossfadeTiles(
      repaints.filter((repaint): repaint is TileRepaint => repaint !== null),
      generation,
    );
  }

  /** Paints the new tile images with a short opacity crossfade, all tiles in
   * lockstep: each frame redraws the snapshotted old pixels and blends the
   * new image on top at rising alpha, then lands on an exact putImageData.
   * Bails out mid-fade when a newer recolor pass or a full re-render bumps
   * the generation, since that pass repaints every tile itself. */
  private crossfadeTiles(
    repaints: TileRepaint[],
    generation: number,
  ): Promise<void> {
    if (
      repaints.length === 0 ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      for (const { tile, imageData } of repaints) {
        const context = tile.canvas.getContext("2d");
        context?.putImageData(imageData, 0, 0);
        this.paintTierOverlay(tile.canvas, tile.tier);
      }
      return Promise.resolve();
    }

    const fades = repaints.flatMap(({ tile, imageData }) => {
      const context = tile.canvas.getContext("2d");
      if (!context) {
        return [];
      }
      // Snapshot the currently displayed pixels (possibly themselves
      // mid-fade toward a superseded palette) and stage the new image on a
      // canvas of its own: putImageData ignores alpha compositing, so the
      // blend has to go through drawImage.
      const oldPixels = document.createElement("canvas");
      oldPixels.width = tile.width;
      oldPixels.height = tile.height;
      oldPixels.getContext("2d")?.drawImage(tile.canvas, 0, 0);
      const newPixels = document.createElement("canvas");
      newPixels.width = tile.width;
      newPixels.height = tile.height;
      newPixels.getContext("2d")?.putImageData(imageData, 0, 0);
      return [
        {
          context,
          imageData,
          oldPixels,
          newPixels,
          canvas: tile.canvas,
          tier: tile.tier,
        },
      ];
    });

    return new Promise((resolve) => {
      // Anchored to the first frame's own timestamp: rAF timestamps are
      // vsync-aligned and can precede a performance.now() taken when the
      // fade is scheduled, and a negative progress would be silently
      // ignored by the globalAlpha setter, painting the new image at full
      // opacity for one frame.
      let start: number | null = null;
      const frame = (now: number) => {
        if (generation !== this.recolorGeneration) {
          resolve();
          return;
        }
        start ??= now;
        const progress = Math.min(1, (now - start) / RECOLOR_FADE_MS);
        if (progress === 1) {
          // The blended frames are compositing approximations; finish with
          // the worker's exact pixels, then redraw the diagnostics overlay
          // (issue #50) on top of the settled pixels.
          for (const fade of fades) {
            fade.context.putImageData(fade.imageData, 0, 0);
            this.paintTierOverlay(fade.canvas, fade.tier);
          }
          resolve();
          return;
        }
        for (const fade of fades) {
          fade.context.globalAlpha = 1;
          fade.context.drawImage(fade.oldPixels, 0, 0);
          fade.context.globalAlpha = progress;
          fade.context.drawImage(fade.newPixels, 0, 0);
          fade.context.globalAlpha = 1;
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }

  /** Applies a color-only settings change (scheme, reversal, hue/saturation/
   * lightness sliders, color space) by recoloring the on-screen tiles in
   * place — these settings don't affect escape values, so no re-render is
   * needed in either palette mode. Tiles still rendering were requested with
   * the old colors; the tile layer rewrites each of them with the live
   * settings when its escape values arrive. */
  applyColorSettings() {
    this.recolorVisibleTiles();
    // The Julia thumbnail uses the same palette; keep it in step.
    this.navigatorPanel?.refresh();
    // The histogram panel's palette strip shows these same colors.
    this.paletteHistogram?.update();
  }

  /** Applies an explicit palette-window or color-mapping change (a marker
   * drag, the histogram-coloring slider) without re-rendering: rebuild the
   * equalization CDF for the new window — under histogram coloring it spans
   * exactly the window, so moving a bound reshapes the table — then repaint
   * in place. Unlike the settle-time fits this skips the mid-load guard: the
   * user is acting on the histogram they can see, so the rebuild uses the
   * same (possibly still-loading) data; the load handler's full fit follows
   * as usual. */
  applyPaletteWindowChange() {
    this.rebuildPaletteCdf();
    this.recolorVisibleTiles();
    // The Julia thumbnail follows the same color-mapping setting.
    this.navigatorPanel?.refresh();
    // The histogram panel's palette strip warps with the mapping.
    this.paletteHistogram?.update();
  }

  /** Applies an explicit palette-range action (a reset, or enabling
   * auto-adjust) without re-rendering: in auto mode fit to the on-screen
   * tiles, then repaint in place. */
  refitPaletteAndRecolor() {
    this.applyDetectedPaletteRange();
    this.recolorVisibleTiles();
    // The refit moved the palette bounds; keep the histogram markers in step.
    this.paletteHistogram?.update();
    // The Julia thumbnail maps its escape counts over the same palette range.
    this.navigatorPanel?.refresh();
  }

  /** Runs when every visible tile has finished rendering: fit the palette to
   * the complete view (auto mode) and repaint if the fit moved anything.
   * Mid-load color changes need no handling here — each arriving tile
   * rewrites itself with the live settings (see MandelbrotLayer). */
  private handleTilesLoaded() {
    if (this.applyDetectedPaletteRange()) {
      this.recolorVisibleTiles();
    }
  }

  private handleMapClick = (e: L.LeafletMouseEvent) => {
    if (e.originalEvent.altKey && e.originalEvent.shiftKey) {
      this.centerOnMinibrot(e.latlng);
    } else if (e.originalEvent.altKey) {
      this.setView(e.latlng, this.getZoom());
    }
  };

  /** Centers the view on the minibrot at (or around) a clicked map location,
   * keeping the zoom, framed the way the default view (re -0.5) frames the
   * whole set. The wasm finds the minibrot in arbitrary precision
   * (mandelbrot/src/nucleus.rs) and the view pans there like any other
   * centering, then lands exactly (see panToCoordinates). Centers on the
   * clicked point when no minibrot center lies within the view, and does
   * nothing when the view has changed by the time the search finishes. */
  async centerOnMinibrot(latLng: L.LatLng) {
    const zoom = this.getZoom();
    const position = this.latLngToTilePosition(latLng, zoom);
    // The search may return a nucleus up to the farthest viewport corner
    // from the click, so it never lands somewhere the user could not see.
    const size = this.getSize();
    const point = this.latLngToContainerPoint(latLng);
    const viewRadius =
      Math.hypot(
        Math.max(point.x, size.x - point.x),
        Math.max(point.y, size.y - point.y),
      ) / this.mandelbrotLayer.getTileSize().x;
    const viewChangeCount = this.viewChangeCount;

    this.activeNucleusSearches += 1;
    this.updateLoadingSpinner();
    let nucleus;
    try {
      nucleus = await this.regionRenderer.minibrotNucleusAtPoint(
        position,
        zoom,
        viewRadius,
      );
    } catch (error) {
      // The pool was terminated by a full re-render, or the search failed:
      // fall back to the clicked point below.
      console.warn("Minibrot center search failed:", error);
      nucleus = null;
    } finally {
      this.activeNucleusSearches -= 1;
      this.updateLoadingSpinner();
    }

    if (viewChangeCount !== this.viewChangeCount) {
      return;
    }
    if (!nucleus) {
      this.setView(latLng, zoom);
      return;
    }

    // The wasm refines the nucleus to 64 bits below the pixel size; keep
    // that many (decimalDigitsForZoom already adds 32 bits of headroom).
    const digits = decimalDigitsForZoom(this.effectiveZoom + 32);
    this.panToCoordinates(
      roundDecimalString(nucleus.re, digits),
      roundDecimalString(nucleus.im, digits),
    );
  }

  /** The map location of arbitrary-precision coordinates at a Leaflet zoom:
   * the inverse of coordinatesAtLatLng. The offset from the world origin is
   * taken in decimal, so this is accurate to f64 in map units (far below a
   * pixel) for any location near the view, at any depth. */
  latLngAtCoordinates(re: string, im: string, zoom: number): L.LatLng {
    const x = this.tileCoordinateForOffset(
      scaledDifference(re, this.origin.re, this.zoomOffset),
      zoom,
    );
    const y = this.tileCoordinateForOffset(
      -scaledDifference(im, this.origin.im, this.zoomOffset),
      zoom,
    );
    return this.unproject(
      L.point(x, y).scaleBy(this.mandelbrotLayer.getTileSize()),
      zoom,
    );
  }

  /** Pans to exact coordinates at the current zoom, animated like any other
   * pan. Leaflet pans in whole pixels, so once the pan arrives the world
   * origin is re-anchored on the exact coordinates (a sub-pixel move, held
   * seamless by holdCurrentFrame), which keeps the view centered on them as
   * the user zooms straight in. A pan that is interrupted (a drag, a zoom)
   * is left where it stopped. */
  panToCoordinates(re: string, im: string) {
    const zoom = this.getZoom();
    const effectiveZoom = this.effectiveZoom;
    const target = this.latLngAtCoordinates(re, im, zoom);

    // Detached before it runs, not after as Leaflet's once() does: when the
    // view is already on target, setView ends the move synchronously, and
    // the re-anchor below fires moveend again inside this handler.
    const land = () => {
      this.off("moveend", land);
      const offset = this.latLngToContainerPoint(target).subtract(
        this.getSize().divideBy(2),
      );
      if (
        this.getZoom() === zoom &&
        Math.abs(offset.x) <= 1 &&
        Math.abs(offset.y) <= 1
      ) {
        this.holdCurrentFrame(() =>
          this.goToCoordinates(re, im, effectiveZoom),
        );
      }
    };
    this.on("moveend", land);
    this.setView(target, zoom);
  }

  /** Runs a view change that moves the picture by less than a pixel but
   * re-renders every tile (an origin re-anchor), covering the map with a
   * snapshot of the tiles on screen until the new ones finish, so it does
   * not flash blank tiles. The snapshot is dropped as soon as the layer
   * loads or the view starts changing again. */
  private holdCurrentFrame(change: () => void) {
    const container = this.getContainer();
    const bounds = container.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const snapshot = document.createElement("canvas");
    snapshot.className = "frame-hold";
    snapshot.width = Math.round(bounds.width * ratio);
    snapshot.height = Math.round(bounds.height * ratio);
    const context = snapshot.getContext("2d");
    if (!context) {
      change();
      return;
    }
    context.imageSmoothingEnabled =
      !container.classList.contains("hard-pixels");
    // Tile containers are in zoom order, so any lingering lower-zoom tiles
    // are drawn first and the current zoom's tiles end up on top.
    for (const tile of this.mandelbrotLayer
      .getContainer()
      ?.querySelectorAll<HTMLCanvasElement>("canvas.leaflet-tile-loaded") ??
      []) {
      const rect = tile.getBoundingClientRect();
      context.drawImage(
        tile,
        (rect.left - bounds.left) * ratio,
        (rect.top - bounds.top) * ratio,
        rect.width * ratio,
        rect.height * ratio,
      );
    }
    container.appendChild(snapshot);

    change();

    const release = () => {
      snapshot.remove();
      this.off("movestart zoomstart viewreset resize", release);
      this.mandelbrotLayer.off("load", release);
    };
    if (!this.mandelbrotLayer.isLoading()) {
      release();
      return;
    }
    this.on("movestart zoomstart viewreset resize", release);
    this.mandelbrotLayer.on("load", release);
  }

  /** Moves the world origin to the current view center so Leaflet's own zoom
   * and pixel coordinates stay well within f64 precision. */
  private rebaseOriginIfNeeded() {
    const leafletZoom = this.getZoom();
    const needsRebase =
      leafletZoom > MAX_LEAFLET_ZOOM ||
      (this.zoomOffset > 0 && leafletZoom < MIN_LEAFLET_ZOOM_WITH_OFFSET);

    if (!needsRebase) {
      return;
    }

    const effectiveZoom = Math.round(this.effectiveZoom);
    this.origin = this.currentCenterCoordinates();
    this.zoomOffset = Math.max(0, effectiveZoom - REBASED_LEAFLET_ZOOM);

    const mapWithResetView = this as unknown as MapWithResetView;
    mapWithResetView._resetView([0, 0], effectiveZoom - this.zoomOffset);
  }

  /** Navigates to the given coordinates by re-anchoring the world origin
   * there, so the target is exact at any zoom depth. */
  goToCoordinates(re: string, im: string, zoom: number) {
    this.origin = { re, im };
    this.zoomOffset =
      zoom > MAX_LEAFLET_ZOOM
        ? Math.max(0, Math.round(zoom) - REBASED_LEAFLET_ZOOM)
        : 0;

    const mapWithResetView = this as unknown as MapWithResetView;
    mapWithResetView._resetView([0, 0], zoom - this.zoomOffset);
  }

  private async cancelTileTasksOnWrongZoom() {
    this.queuedTileTasks = this.queuedTileTasks.filter(({ task, position }) => {
      if (position.z !== this.getZoom()) {
        task.cancel();
        return false;
      }
      return true;
    });
  }

  /** Drops the cached escape data and marks in-flight tile renders stale:
   * their results still paint, but no longer record into the cache, so tiles
   * computed under the superseded render parameters cannot repopulate it and
   * feed palette detection. */
  invalidateTileCache() {
    this.renderGeneration += 1;
    this.tileCache.clear();
    this.updateRendererStatus();
  }

  /** Whether the renderer setting sends a tile to the GPU. */
  private drawsOnGpu(payload: TileRenderPayload): boolean {
    const { renderer } = this.config;
    return (
      renderer !== "cpu" &&
      gpuLimit(payload) === null &&
      (renderer === "gpu" || prefersGpu(payload))
    );
  }

  /** The GPU half of an on-screen tile's request, or undefined to render it
   * with wasm. Only on-screen tiles ask for the GPU: exports and animations
   * must not depend on a device setting. */
  gpuRequest(payload: TileRenderPayload): CalculateRequest["gpu"] {
    return this.drawsOnGpu(payload)
      ? { inject: gpuFailureInjection }
      : undefined;
  }

  /** Applies a change of the renderer setting, re-rendering only a view that
   * changes hands. */
  applyRendererChange() {
    const drewOnGpu = this.viewDrawsOnGpu;
    this.updateRendererStatus();
    if (this.viewDrawsOnGpu !== drewOnGpu) {
      this.refresh();
    }
  }

  /** The GPU crashed, hung or would not start: set the renderer to CPU, so a
   * bad driver does not fail on every visit. The wasm finishes the view, since
   * each tile reads the setting when a worker picks it up. */
  handleGpuStopped() {
    if (this.config.renderer !== "cpu") {
      this.config.renderer = "cpu";
      this.updateRendererStatus();
      this.rendererStatusSignal.value = GPU_STOPPED_STATUS;
    }
  }

  /** Describes who draws the current view. While it loads this is who has been
   * asked to; once loaded, who did, as failed GPU tiles fall back to wasm. */
  private updateRendererStatus() {
    // Every tile of a view shares the properties that decide the route.
    const zoom = this.getZoom();
    const payload = this.mandelbrotLayer.buildTilePayload({
      xMin: 0,
      xMax: 1,
      yMin: 0,
      yMax: 1,
      zoom,
    });
    this.viewDrawsOnGpu = this.drawsOnGpu(payload);
    const { renderer } = this.config;
    if (renderer === "cpu") {
      if (this.rendererStatusSignal.value !== GPU_STOPPED_STATUS) {
        this.rendererStatusSignal.value = "";
      }
      return;
    }
    const tiles = this.tileCache.tilesAtZoom(zoom);
    const fellBack =
      !this.layerLoading &&
      tiles.length > 0 &&
      tiles.every((tile) => tile.canvas.dataset.lane === "wasm");
    const usesGpu = this.viewDrawsOnGpu && !fellBack;
    if (renderer === "auto") {
      this.rendererStatusSignal.value = usesGpu ? "Using GPU" : "Using CPU";
    } else {
      const limit = gpuLimit(payload);
      this.rendererStatusSignal.value = usesGpu
        ? ""
        : `Using CPU${limit ? `: ${limit}` : ""}`;
    }
  }

  private async createPool() {
    if (this.pool) {
      await this.pool.terminate(true);
    }
    const { Worker, spawn } = await import("threads");
    // Multibrot views run separate wasm kernels that the worker's init
    // warmup does not tier up; warm the one matching the view's depth during
    // spawn (before the pool hands the worker any tile) so multibrot tiles
    // never render under Liftoff. Direct-depth multibrot views render every
    // tile through the direct general stream kernel and deep ones through
    // the general perturbation kernel, so the two warmups are exclusive.
    // Power-2 loads skip both entirely (see worker.js).
    const isMultibrot = Boolean(this.config?.power && this.config.power !== 2);
    const initialZoom = this.config?.zoom ?? 0;
    const warmGeneralKernel = isMultibrot && initialZoom >= DEEP_ZOOM_THRESHOLD;
    const warmGeneralDirectKernel =
      isMultibrot && initialZoom < DEEP_ZOOM_THRESHOLD;
    // Likewise for the exponent-2 perturbation kernels: only views already
    // at depth need one warm, and shallow views that later zoom past a
    // threshold tier it up naturally over their first few tiles. Views at
    // float-exp depth render every tile through the hybrid float-exp kernel,
    // not the perturbation-f64 one, so the two warmups are exclusive.
    const warmFloatExpKernel =
      !isMultibrot && initialZoom >= FLOAT_EXP_THRESHOLD;
    const warmDeepKernel =
      !isMultibrot && !warmFloatExpKernel && initialZoom >= DEEP_ZOOM_THRESHOLD;
    this.poolRendersDirectQuadratic =
      !isMultibrot && initialZoom < DEEP_ZOOM_THRESHOLD;
    const poolSize = renderPoolSize();
    this.poolSize = poolSize;
    let spawnedWorkers = 0;
    let signalPoolSpawned: () => void;
    this.poolSpawned = new Promise((resolve) => {
      signalPoolSpawned = resolve;
    });
    this.pool = Pool(async () => {
      const worker = await spawn(new Worker("./worker.js"));
      if (warmGeneralKernel) {
        await worker({ type: "warmupGeneral" });
      }
      if (warmGeneralDirectKernel) {
        await worker({ type: "warmupGeneralDirect" });
      }
      if (warmFloatExpKernel) {
        await worker({ type: "warmupFloatExp" });
      }
      if (warmDeepKernel) {
        await worker({ type: "warmupDeep" });
      }
      if (++spawnedWorkers === poolSize) {
        signalPoolSpawned();
      }
      return worker;
    }, poolSize);
  }

  async refresh(resetView = false) {
    this.applyDetectedPaletteRange();
    // Every tile re-renders below: cached escape data is stale (it may
    // describe a different iteration cap), and in-flight recolor results
    // must not paint over the fresh tiles.
    this.invalidateTileCache();
    this.recolorGeneration += 1;
    await this.createPool();
    if (resetView) {
      const home = homeView(this.initialConfig, this.config.power);
      this.goToCoordinates(home.re, home.im, home.zoom);
    } else {
      this.goToCoordinates(this.config.re, this.config.im, this.config.zoom);
    }
    // Every rerender-effect settings change (iteration cap, power, coloring
    // method, smoothing, supersampling) comes through here, and the
    // navigator's thumbnails depend on several of them — notified explicitly,
    // like the recolor-path appliers below do, rather than via the view
    // events this method happens to fire. Its settings fingerprint makes the
    // ones that don't affect it (supersampling) free.
    this.navigatorPanel?.refresh();
  }

  /** A point-in-time copy of the config for long-running operations (image
   * export, animation generation): the live config is rewritten under them —
   * the auto palette fit moves the window as tiles settle, navigation
   * rewrites the coordinates — and an operation that reads it late can stamp
   * metadata, name files, or color frames in ways that don't match the
   * pixels it rendered. */
  /** Mirrors the settled view into the config's view-state signals. Always
   * the truthful coordinates: the share URL, exports, filenames, and the
   * sidebar's location inputs all read these same fields, so writing
   * anything else (an earlier version snapped views near the initial one to
   * its exact values) labels the pixels on screen with a view up to the snap
   * tolerance away. The near-initial affordance that snap provided — hiding
   * the location reset button — lives in isAtInitialView instead. */
  publishViewState = throttle(() => {
    const { re, im } = this.currentCenterCoordinates();
    this.store.patch({ re, im, zoom: this.effectiveZoom });
  }, 200);

  configSnapshot(): MandelbrotConfig {
    return this.store.snapshot();
  }

  getShareUrl() {
    return buildShareUrl(this.config);
  }
}

export default MandelbrotMap;
