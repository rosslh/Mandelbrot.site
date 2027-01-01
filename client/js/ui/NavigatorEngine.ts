import * as L from "leaflet";
import throttle from "lodash/throttle";
import type MandelbrotMap from "../MandelbrotMap";
import MinimapView, { thumbnailRenderSize } from "../MinimapView";
import { buildPaletteCdf, measureRender } from "../TileCache";
import { renderSettingsFingerprint, standaloneColoring } from "../config";
import type { ColoringOptions } from "../protocol";
import type { NavigatorMode } from "../state/uiState";
import { lastInputWasTouch } from "../device";
import { type Orbit, orbitAtPoint } from "../orbit";

// Minimum spacing between Julia renders while the cursor moves. Each render is
// a small offscreen image on the worker pool; throttling bounds pool traffic
// while tiles are also rendering, but keeps the preview tracking the cursor
// live instead of waiting for it to stop.
const RENDER_THROTTLE_MS = 120;

// The complex-plane width of the Julia thumbnail's fixed view — [-2, 2] on
// each axis, matching JULIA_VIEW_HALF_EXTENT in mandelbrot/src/lib.rs. One
// thumbnail pixel spans JULIA_VIEW_EXTENT / size of the `c`-plane.
const JULIA_VIEW_EXTENT = 4;

// The orbit runs to the map's iteration cap, up to this: the cap can be set
// into the billions, and the orbit is redrawn on every cursor move.
const ORBIT_MAX_ITERATIONS = 5000;

// Orbit geometry, in CSS pixels. Everything is drawn over a dark outline so it
// reads on any palette.
const ORBIT_LINE_WIDTH_CSS_PX = 1.5;
const ORBIT_DOT_RADIUS_CSS_PX = 2.5;
const ORBIT_MARKER_RADIUS_CSS_PX = 4.5;
const ORBIT_OUTLINE_CSS_PX = 1;

// How far the thumbnail is darkened beneath the orbit, so the orbit is the
// brightest thing in the panel on any palette.
const ORBIT_BACKDROP_OPACITY = 0.55;

// Later steps fade toward this opacity, and their dots shrink with them, so
// the path's direction shows.
const ORBIT_MIN_OPACITY = 0.45;
const ORBIT_FADE_STEPS = 30;

// The hints end without a period so that ORBIT_HINT can follow the Julia ones.
export const NAVIGATOR_HINTS: Record<NavigatorMode, string> = {
  julia: "The Julia set for the point under the cursor",
  minimap: "Where the current view sits in the Mandelbrot set",
};

// Without a cursor the Julia set follows the view.
export const NAVIGATOR_TOUCH_HINTS: Record<NavigatorMode, string> = {
  ...NAVIGATOR_HINTS,
  julia: "The Julia set for the center of the view",
};

export const ORBIT_HINT = ", with the path z takes from 0";

export const NAVIGATOR_CANVAS_LABELS: Record<NavigatorMode, string> = {
  julia: "Julia set for the point under the cursor",
  minimap: "Minimap of the Mandelbrot set with the current view marked",
};

export type NavigatorEngineOptions = {
  canvas: HTMLCanvasElement;
  // The active view mode; owned by the NavigatorPanel component (persisted
  // via uiState), read at render time.
  getMode: () => NavigatorMode;
  // Whether the Julia view draws the orbit of `c` over the thumbnail.
  getShowOrbit: () => boolean;
  // Whether the panel is showing; nothing renders while it is closed (the
  // component calls renderCurrentMode when it opens).
  isPanelOpen: () => boolean;
  // Reports the Julia parameter readout, or "" in minimap mode.
  onCoordinates: (text: string) => void;
  // Reports how many iterations the drawn orbit took, and whether it escaped.
  onOrbitIterations: (text: string) => void;
};

/** The engine behind the Navigator panel: one square canvas with two views.
 *
 * Julia mode (issue #12): a thumbnail of the filled Julia set for the
 * parameter `c` under the cursor, iterating `z -> z^power + c`. It follows
 * the cursor over the map; when the cursor leaves the map it falls back to
 * the center of the visible region, so the panel always shows something
 * meaningful. Renders through the same worker pool as the tile layer (a
 * dedicated wasm entrypoint, `render_julia`), throttled so cursor movement
 * does not flood the pool — and skipped entirely when `c` did not move enough
 * to change the image, which is every cursor move once the view is deeply
 * zoomed. The thumbnail runs its own palette auto-adjust, refitting the
 * window to its own iteration range on every render (see thumbnailColoring):
 * the map's window — auto-fit or manual — describes the view's iteration
 * counts, not the Julia set's. The orbit of `c` is drawn over it: the orbit
 * lives in the thumbnail's own plane, whose fixed window holds it at any map
 * zoom. It is computed here rather than on the pool, so it follows every
 * cursor move over the last image.
 *
 * Minimap mode (the default): a fixed full-set view of the Mandelbrot set
 * with a marker for the current viewport (see MinimapView) — an orientation
 * aid that keeps a deep zoom anchored to where in the set it lives.
 *
 * The NavigatorPanel component owns the markup (mode select, hint,
 * coordinates line) and this engine's lifecycle; worker renders, cursor
 * tracking, and canvas painting live here. */
class NavigatorEngine {
  private map: MandelbrotMap;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private options: NavigatorEngineOptions;
  private minimap: MinimapView;
  // Where the cursor is over the map, or null when it is off the map (in which
  // case the view center stands in for `c`). Tracked in both modes so switching
  // back to Julia resumes from the cursor's position. In screen pixels, because
  // the view can move under a cursor that stays still, and what a latLng refers
  // to changes whenever a deep zoom moves the map's origin.
  private cursor: L.Point | null = null;
  // Increments per render so a stale in-flight result cannot paint over a
  // newer one that resolved first.
  private renderId = 0;
  // What the last painted thumbnail showed, so render() can skip work when
  // nothing perceptible changed. Zoomed in, the whole viewport spans a tiny
  // window of the `c`-plane, so cursor movement sweeps `c` across distances
  // far below what the thumbnail can resolve — without this, every cursor
  // move at depth cost a render for a pixel-identical image.
  private lastRender: {
    image: ImageData;
    re: number;
    im: number;
    size: number;
    settingsKey: string;
  } | null = null;

  // The map's escape time for the last point whose drawn orbit was cut short;
  // null iterations mean the point is in the set.
  private lookedUpEscape: { key: string; iterations: number | null } | null =
    null;
  private isLookingUpEscape = false;

  constructor(map: MandelbrotMap, options: NavigatorEngineOptions) {
    this.map = map;
    this.canvas = options.canvas;
    this.ctx = this.canvas.getContext("2d");
    this.options = options;
    this.minimap = new MinimapView(map, this.canvas);

    // Follow the cursor over the map; leaving the map falls back to the view
    // center (the issue's requirement when the mouse is not in the window).
    // The minimap ignores the cursor, but the position is still recorded so
    // switching back to Julia resumes from it.
    map.on("mousemove", this.handleMouseMove);
    map.on("mouseout", this.handleMouseOut);
    map.on("move", this.handleMove);

    // A pan or zoom moves the fractal: the Julia thumbnail re-derives `c`
    // (which, while the cursor is off the map, is the view center); the
    // minimap only repaints its marker — its image never depends on the
    // view's position, so no worker render is scheduled. An initial load or
    // a resize can change the canvas's laid-out size, so both modes may need
    // a fresh render there.
    map.on("moveend zoomend viewreset load resize", this.handleViewChange);

    // The panel may be constructed before the map's initial view exists, and
    // a Julia render reads the view center (the cursor's off-map fallback) —
    // getCenter() throws until the view exists. whenReady defers the first
    // render to the initial view; later renders are event-driven.
    map.whenReady(() => this.renderCurrentMode());
  }

  /** Detaches the map listeners (component unmount). */
  destroy() {
    this.map.off("mousemove", this.handleMouseMove);
    this.map.off("mouseout", this.handleMouseOut);
    this.map.off("move", this.handleMove);
    this.map.off(
      "moveend zoomend viewreset load resize",
      this.handleViewChange,
    );
  }

  private handleMouseMove = (event: L.LeafletMouseEvent) => {
    // A tap's imitation mouse events would leave the "cursor" behind on the
    // tapped spot, with nothing to ever move it off the map.
    if (lastInputWasTouch()) {
      this.cursor = null;
      return;
    }
    this.cursor = event.containerPoint;
    if (this.mode === "julia") {
      this.followPoint();
    }
  };

  private handleMouseOut = () => {
    this.cursor = null;
    if (this.mode === "julia") {
      this.followPoint();
    }
  };

  /** With no cursor on the map, the view center picks the Julia set, so it
   * follows a drag live. */
  private handleMove = () => {
    if (this.mode === "julia" && !this.cursor) {
      this.followPoint();
    }
  };

  private handleViewChange = () => {
    if (this.mode === "julia") {
      this.followPoint();
    } else if (this.options.isPanelOpen()) {
      this.minimap.refresh();
    }
  };

  /** Brings the Julia view to the current `c`: the orbit at once, the image
   * when the throttle allows. */
  private followPoint() {
    this.paintJulia();
    this.scheduleRender();
  }

  private get mode(): NavigatorMode {
    return this.options.getMode();
  }

  /** Re-renders the active view with the current settings. Called after a
   * palette, color, or iteration change (which both views read at render
   * time) so the panel keeps matching the fractal on screen. The minimap
   * fingerprints its settings, so the palette-window refits the tile layer
   * performs on every pan at depth fall through as repaint-only no-ops. */
  refresh() {
    if (this.mode === "julia") {
      this.scheduleRender();
    } else if (this.options.isPanelOpen()) {
      this.minimap.refresh();
    }
  }

  /** Applies a view-mode switch: the next Julia render must repaint even if
   * `c` is unchanged (the minimap has drawn over the shared canvas in the
   * meantime). The panel hides the readouts in minimap mode. */
  handleModeChanged() {
    this.lastRender = null;
    if (this.mode === "minimap") {
      this.options.onCoordinates("");
    }
    this.renderCurrentMode();
  }

  /** Renders the active view, if the panel is open. */
  renderCurrentMode() {
    if (!this.options.isPanelOpen()) {
      return;
    }
    if (this.mode === "julia") {
      this.scheduleRender();
    } else {
      this.minimap.refresh();
    }
  }

  /** The point to visualize: the cursor while it is over the map, or the
   * center of the visible region otherwise. */
  private get point(): L.LatLng {
    return this.cursor
      ? this.map.containerPointToLatLng(this.cursor)
      : this.map.getCenter();
  }

  /** The parameter `c` at that point. */
  private parameterC(): { re: number; im: number } {
    return this.map.complexAtLatLngFloat(this.point);
  }

  /** The coloring options the thumbnail's render and recolor use: the
   * standalone profile with the thumbnail's own fit (see standaloneColoring
   * in config.ts). The thumbnail runs its own auto-adjust, fitting the
   * window to its own iteration range on every render — the map's window
   * describes the viewport's iteration counts, which at depth dwarf the
   * Julia set's shallow ones. The normalized modes (distance-estimate,
   * atom-domain) are view techniques the escape-time thumbnail does not
   * share, so their flags are dropped. */
  private thumbnailColoring(
    paletteCdf: Float32Array | null = null,
    window?: { min: number; max: number },
  ): ColoringOptions {
    return standaloneColoring(this.map.config, { paletteCdf, window });
  }

  /** Fingerprint of every setting that affects the thumbnail's pixels, so
   * render() can tell a settings change from a cursor move. */
  private settingsKey(): string {
    return renderSettingsFingerprint(this.map.config, this.thumbnailColoring());
  }

  /** Renders the Julia thumbnail unless the panel is collapsed. Throttled so
   * cursor movement updates the preview live without flooding the pool. */
  private scheduleRender = throttle(() => {
    void this.render();
  }, RENDER_THROTTLE_MS);

  private async render() {
    if (this.mode !== "julia" || !this.options.isPanelOpen() || !this.ctx) {
      return;
    }

    const { re, im } = this.parameterC();
    this.showCoordinates(re, im);

    const size = thumbnailRenderSize(this.canvas);
    const settingsKey = this.settingsKey();
    // Skip the render when `c` moved less than 1/256 of a thumbnail pixel
    // and nothing else changed: no feature of the set can shift visibly for a
    // change that far below the pixel grid, so the image would be
    // indistinguishable. Deliberately ultra-conservative — the payoff is at
    // depth, where the whole viewport spans many orders of magnitude less
    // than even this, so cursor tracking stops costing renders entirely; it
    // also deduplicates the mousemove/moveend/zoomend triggers that land on
    // the same `c`.
    const last = this.lastRender;
    const cEpsilon = JULIA_VIEW_EXTENT / size / 256;
    if (
      last &&
      last.size === size &&
      last.settingsKey === settingsKey &&
      Math.hypot(re - last.re, im - last.im) < cEpsilon
    ) {
      return;
    }

    const id = ++this.renderId;
    try {
      const response = await this.map.regionRenderer.renderJulia(
        re,
        im,
        size,
        true,
      );
      // The thumbnail's own auto-adjust: fit the palette window to this
      // render's iteration range (the same center-weighted percentile fit
      // the tile layer applies to the view) and recolor to it. The fit can
      // only miss for an all-interior render, which a Julia thumbnail never
      // is (its [-2, 2] frame always includes escaping exterior); the plain
      // config-palette image is the nominal fallback. At any nonzero
      // color-mapping strength the thumbnail likewise builds its own
      // equalization CDF from this render's values over the fitted window —
      // the map's viewport-global table describes the view's distribution,
      // not the Julia set's.
      let image = response.image;
      const stats = measureRender(response, size, size);
      if (stats && response.values) {
        const cdf = buildPaletteCdf(
          stats,
          stats.fitted,
          this.map.config.histogramColoring / 100,
        );
        image = await this.map.regionRenderer.recolor(
          response.values,
          this.thumbnailColoring(cdf, stats.fitted),
        );
      }
      // A newer render (or a pool re-creation that resolved out of order)
      // supersedes this one — as does a switch to the minimap, which now
      // owns the canvas.
      if (id !== this.renderId || this.mode !== "julia" || !this.ctx) {
        return;
      }
      const imageData = new ImageData(
        Uint8ClampedArray.from(image),
        size,
        size,
      );
      this.lastRender = { image: imageData, re, im, size, settingsKey };
      this.paintJulia();
    } catch {
      // The pool was terminated by a re-render; the next scheduled render
      // retries against the fresh pool.
    }
  }

  /** Paints the last rendered thumbnail and, if enabled, the orbit of the
   * current `c` over it. Does nothing until there is a thumbnail. */
  paintJulia() {
    const last = this.lastRender;
    if (
      this.mode !== "julia" ||
      !this.options.isPanelOpen() ||
      !this.ctx ||
      !last
    ) {
      return;
    }
    // Size the backing store to the render (setting it also clears the
    // canvas, so only on change); CSS keeps the displayed size.
    if (this.canvas.width !== last.size || this.canvas.height !== last.size) {
      this.canvas.width = last.size;
      this.canvas.height = last.size;
    }
    this.ctx.putImageData(last.image, 0, 0);
    if (this.options.getShowOrbit()) {
      this.drawOrbit(this.ctx, last.size);
    }
  }

  private drawOrbit(ctx: CanvasRenderingContext2D, size: number) {
    const pxPerUnit = size / JULIA_VIEW_EXTENT;
    const scale = size / (this.canvas.clientWidth || size);
    const orbit = this.currentOrbit(
      // Errors under half a CSS pixel don't show.
      (0.5 * scale) / pxPerUnit,
    );
    this.showOrbitIterations(orbit);
    const points = orbit.points.map(({ re, im }) => ({
      x: size / 2 + re * pxPerUnit,
      y: size / 2 - im * pxPerUnit,
    }));
    const opacity = (step: number) =>
      Math.max(ORBIT_MIN_OPACITY, 1 - step / ORBIT_FADE_STEPS);
    const outline = ORBIT_OUTLINE_CSS_PX * scale;
    // The steps past the fade share one style, so they are drawn as a single
    // path, where overlapping steps don't add up to a blob.
    const last = points.length - 1;
    const tailStart = Math.min(
      last,
      Math.ceil(ORBIT_FADE_STEPS * (1 - ORBIT_MIN_OPACITY)),
    );
    // Orbits mostly retrace themselves, and painting is what makes long ones
    // slow, so lines and dots that match an earlier one to the CSS pixel are
    // left out.
    const tailLines: number[] = [];
    const tailDots: number[] = [];
    const drawn = new Set<string>();
    const isNew = (key: string) => !drawn.has(key) && Boolean(drawn.add(key));
    const pixelOf = ({ x, y }: { x: number; y: number }) =>
      `${Math.round(x / scale)},${Math.round(y / scale)}`;
    let previousPixel = pixelOf(points[tailStart]);
    for (let step = tailStart + 1; step <= last; step++) {
      const pixel = pixelOf(points[step]);
      if (isNew(`${previousPixel},${pixel}`)) {
        tailLines.push(step);
      }
      if (isNew(pixel)) {
        tailDots.push(step);
      }
      previousPixel = pixel;
    }

    ctx.save();
    ctx.fillStyle = `rgba(0, 0, 0, ${ORBIT_BACKDROP_OPACITY})`;
    ctx.fillRect(0, 0, size, size);
    ctx.lineCap = "round";
    // Each step's line runs to it from the step before.
    const strokeLines = (steps: number[], alpha: number) => {
      ctx.globalAlpha = alpha * 0.85;
      ctx.beginPath();
      for (const step of steps) {
        ctx.moveTo(points[step - 1].x, points[step - 1].y);
        ctx.lineTo(points[step].x, points[step].y);
      }
      ctx.stroke();
    };
    const strokeOrbit = (color: string, width: number) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      strokeLines(tailLines, ORBIT_MIN_OPACITY);
      for (let step = tailStart; step > 0; step--) {
        strokeLines([step], opacity(step));
      }
    };
    const line = ORBIT_LINE_WIDTH_CSS_PX * scale;
    strokeOrbit("#000000", line + 2 * outline);
    strokeOrbit("#ffffff", line);

    const fillDots = (
      steps: number[],
      radius: number,
      color: string,
      alpha: number,
    ) => {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const step of steps) {
        const { x, y } = points[step];
        ctx.moveTo(x + radius, y);
        ctx.arc(x, y, radius, 0, 2 * Math.PI);
      }
      ctx.fill();
    };
    const fillDot = (step: number, radius: number, color: string) =>
      fillDots([step], radius, color, opacity(step));
    const dotRadius = (step: number) =>
      ORBIT_DOT_RADIUS_CSS_PX * scale * (0.5 + opacity(step) / 2);
    const tailRadius = dotRadius(last);
    fillDots(tailDots, tailRadius + outline, "#000000", ORBIT_MIN_OPACITY);
    fillDots(tailDots, tailRadius, "#ffffff", ORBIT_MIN_OPACITY);
    for (let step = tailStart; step > 1; step--) {
      fillDot(step, dotRadius(step) + outline, "#000000");
      fillDot(step, dotRadius(step), "#ffffff");
    }

    // The path's two fixed landmarks go on top: c as a solid disc, and the
    // start, 0, as a ring.
    const marker = ORBIT_MARKER_RADIUS_CSS_PX * scale;
    if (points.length > 1) {
      fillDot(1, marker + outline, "#000000");
      fillDot(1, marker, "#ffffff");
    }
    fillDot(0, marker + outline, "#000000");
    fillDot(0, marker, "#ffffff");
    fillDot(0, marker - 1.5 * scale, "#000000");
    ctx.restore();
  }

  /** The orbit of the current point. It uses the full-precision location: deep
   * points can share their f64 `c`. */
  private currentOrbit(tolerance: number): Orbit {
    const { power, maxIterations } = this.map.config;
    const zoom = this.map.getZoom();
    const position = this.map.latLngToTilePosition(this.point, zoom);
    return orbitAtPoint({
      ...this.map.pointLocation(position, zoom),
      power,
      // One more than the iterations, for the step from 0 to c.
      maxSteps: Math.min(maxIterations, ORBIT_MAX_ITERATIONS) + 1,
      tolerance,
    });
  }

  /** Shows the orbit's length beneath the thumbnail. "Over" means what "in
   * set" does on the map: no escape within the iteration cap. An orbit that
   * was cut short before that shows how much is drawn, and how it really ends
   * once the map's own calculation has answered. Like the map's escape times,
   * the count starts from c: 0 to c is not counted. */
  private showOrbitIterations({ points, end }: Orbit) {
    const { maxIterations } = this.map.config;
    const count = points.length - 2;
    const format = (value: number) =>
      `${value.toLocaleString()} iteration${value === 1 ? "" : "s"}`;
    let text: string;
    if (end === "escaped") {
      text = `Escapes after ${format(count)}`;
    } else if (end === "repeats" || count >= maxIterations) {
      text = `Over ${format(maxIterations)}`;
    } else {
      const escape = this.escapeAtPoint();
      if (!escape) {
        text = `First ${format(count)}`;
      } else if (escape.iterations === null) {
        text = `First ${count.toLocaleString()} of over ${maxIterations.toLocaleString()}`;
      } else {
        text = `First ${count.toLocaleString()}, escapes after ${escape.iterations.toLocaleString()}`;
      }
    }
    this.options.onOrbitIterations(text);
  }

  /** The map's escape time for the current point, if it is known. Otherwise
   * starts looking it up, and repaints when the answer arrives. One lookup
   * runs at a time, so a moving cursor never holds more than one worker; the
   * repaint starts the next one if the point has changed meanwhile. */
  private escapeAtPoint(): { iterations: number | null } | null {
    const latLng = this.point;
    // The full-precision coordinates: deep points can share their f64 `c`.
    const { re, im } = this.map.coordinatesAtLatLng(latLng);
    const { maxIterations, power } = this.map.config;
    const key = [re, im, maxIterations, power].join();
    if (this.lookedUpEscape?.key === key) {
      return this.lookedUpEscape;
    }
    if (!this.isLookingUpEscape) {
      void this.lookUpEscape(latLng, key);
    }
    return null;
  }

  private async lookUpEscape(latLng: L.LatLng, key: string) {
    this.isLookingUpEscape = true;
    try {
      const zoom = this.map.getZoom();
      const iterations = await this.map.regionRenderer.escapeIterationsAtPoint(
        this.map.latLngToTilePosition(latLng, zoom),
        zoom,
      );
      this.lookedUpEscape = { key, iterations };
    } catch {
      // The pool was terminated by a re-render; the next repaint retries.
      return;
    } finally {
      this.isLookingUpEscape = false;
    }
    this.paintJulia();
  }

  /** Shows the parameter `c` beneath the thumbnail, e.g. "−0.4 + 0.6i". */
  private showCoordinates(re: number, im: number) {
    const sign = im < 0 ? "−" : "+";
    const reText = re.toPrecision(4).replace("-", "−");
    const imText = Math.abs(im).toPrecision(4);
    this.options.onCoordinates(`${reText} ${sign} ${imText}i`);
  }
}

export default NavigatorEngine;
