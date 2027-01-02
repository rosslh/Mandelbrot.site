import type MandelbrotMap from "./MandelbrotMap";
import type { TilePosition } from "./MandelbrotMap";
import { coloringOptions, standaloneColoring } from "./config";
import { imageDataFrom } from "./device";
import type { LayerTile } from "./frameLayers";
import { widestDensity } from "./layerTile";
import type {
  ColoringOptions,
  FrameColoring,
  MandelbrotResponse,
  TileRect,
  TileRenderPayload,
  WorkerRequest,
  WorkerResponses,
} from "./protocol";
import { buildPaletteCdf, measureRender } from "./TileCache";

/** What a render can set for itself instead of taking it from the map.
 *
 * - `originRe`, `originIm`, `zoomOffset`: the frame the bounds are relative to.
 *   Renders of a fixed region of the plane, like the minimap's, pin it, as the
 *   map's wanders with the view.
 * - `coloring`: the palette mapping. By default the map's equalization table
 *   rides along, so a fresh render matches a recolor of cached values
 *   byte-for-byte and all tiles share one mapping.
 * - `pixelRatio`: how many render pixels span one displayed pixel.
 * - `maxIterations`: the iteration cap.
 *
 * Leave out what should keep its default: the wasm deserializer does not
 * treat a field that is present but undefined as missing. */
export type RenderOptions = Partial<
  Omit<
    TileRenderPayload,
    "bounds" | "imageWidth" | "imageHeight" | "power" | "smoothColoring"
  >
>;

/** Renders regions of the current view through the worker pool — the shared
 * engine behind the visible tile layer and offscreen work (image export;
 * eventually zoom-animation frames and Julia previews). It reads the origin,
 * zoom offset, config, and pool from the map at call time, so it stays valid
 * across pool re-creation. */
class RegionRenderer {
  private map: MandelbrotMap;

  constructor(map: MandelbrotMap) {
    this.map = map;
  }

  /** Runs a request on the next free worker. */
  async run<R extends WorkerRequest>(
    request: R,
  ): Promise<WorkerResponses[R["type"]]> {
    const response = await this.map.pool.queue((worker) => worker(request));
    return response as WorkerResponses[R["type"]];
  }

  /** Snapshots the current render parameters for the given region. Taken at
   * build time rather than when the pool gets to the task: auto palette
   * adjustment mutates the config as background tiles finish, and an export
   * whose columns straddle such a refit comes out with two different color
   * mappings. Returns the escape values only if `options` asks for them. */
  buildPayload(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
    options: RenderOptions = {},
  ): TileRenderPayload {
    const { config, origin, zoomOffset, paletteCdf } = this.map;
    return {
      includeValues: false,
      originRe: origin.re,
      originIm: origin.im,
      bounds,
      zoomOffset,
      maxIterations: config.maxIterations,
      power: config.power,
      imageWidth,
      imageHeight,
      smoothColoring: config.smoothColoring,
      coloring: options.coloring ?? coloringOptions(config, paletteCdf),
      ...options,
    };
  }

  /** The render-to-screen pixel ratio for an offscreen render of the
   * current view at `width x height` (image export, zoom animation): render
   * pixels per on-screen CSS pixel. Those renders expand the view to their
   * own aspect ratio (never crop), so the view's fitting dimension sets the
   * scale. Passed as a render's `pixelRatio`, it makes a distance-estimate
   * export draw the boundary at the weight seen on screen, whatever its
   * resolution. */
  viewPixelRatio(width: number, height: number): number {
    const size = this.map.getSize();
    if (size.x <= 0 || size.y <= 0) {
      return 1;
    }
    return Math.min(width / size.x, height / size.y);
  }

  /** The escape iteration count at a single point, computed as a one-pixel
   * render (so it uses the same kernels — and matches the same pixels — as
   * the visible tiles at any zoom depth). Returns null when the point does
   * not escape within the current iteration cap. The bounds span one screen
   * pixel so the direct/perturbation tier choice matches the tile layer's. */
  async escapeIterationsAtPoint(
    position: TilePosition,
    zoom: number,
  ): Promise<number | null> {
    const pixelSpan = 1 / this.map.mandelbrotLayer.getTileSize().x;
    const bounds: TileRect = {
      xMin: position.x,
      xMax: position.x + pixelSpan,
      yMin: position.y,
      yMax: position.y + pixelSpan,
      zoom,
    };

    return (await this.renderRegion(bounds, 1, 1)).maxIter;
  }

  /** The exterior distance estimate from a single point to the boundary of
   * the set, in complex-plane units, via a dedicated scalar wasm loop that
   * tracks the orbit derivative (issue #42). Returns null when the point is
   * inside the set (or the estimate is otherwise unavailable), which the wasm
   * signals with a negative value. Reads the same origin, zoom offset, and
   * config as a tile render, so its point matches the tile layer's pixels. */
  async distanceToBoundaryAtPoint(
    position: TilePosition,
    zoom: number,
  ): Promise<number | null> {
    const distance = await this.run({
      type: "distanceEstimate",
      payload: this.pointQuery(position, zoom),
    });

    return distance < 0 ? null : distance;
  }

  /** The period of the attracting cycle at a single point, via a dedicated
   * scalar wasm loop that settles the orbit onto its cycle and measures the
   * cycle length (issue #39). Returns null when the point is not in the set
   * (or no cycle could be resolved), which the wasm signals with 0. The main
   * cardioid is period 1, the period-2 bulb period 2, a minibrot's cardioid
   * its own higher period. Only the quadratic set has a period readout, so the
   * wasm reports 0 for other exponents. Reads the same origin, zoom offset, and
   * config as a tile render, so its point matches the tile layer's pixels. */
  async periodAtPoint(
    position: TilePosition,
    zoom: number,
  ): Promise<number | null> {
    const period = await this.run({
      type: "period",
      payload: this.pointQuery(position, zoom),
    });

    return period > 0 ? period : null;
  }

  /** The exact center (nucleus) of the minibrot around a point, found in
   * arbitrary precision by the wasm (see mandelbrot/src/nucleus.rs): the
   * period of the atom domain the point lies in, then Newton's method on the
   * critical orbit, climbing from a clicked bulb to its minibrot's cardioid.
   * `viewRadius` (tile units at `zoom`) bounds how far from the point the
   * nucleus may be. Returns null when no minibrot center lies within it. */
  async minibrotNucleusAtPoint(
    position: TilePosition,
    zoom: number,
    viewRadius: number,
  ): Promise<WorkerResponses["minibrotNucleus"]> {
    return this.run({
      type: "minibrotNucleus",
      payload: { ...this.pointQuery(position, zoom), viewRadius },
    });
  }

  private pointQuery(position: TilePosition, zoom: number) {
    const { maxIterations, power } = this.map.config;
    return { ...this.map.pointLocation(position, zoom), maxIterations, power };
  }

  /** Renders a `size x size` Julia set thumbnail for the parameter
   * `c = (cRe, cIm)` under the cursor (issue #12), with its escape values. Uses
   * the map's current settings, so the preview matches the fractal on screen.
   * `c` is an ordinary f64: Julia sets live within `|c| < 2`, far inside f64
   * precision, so the cursor's deep-zoom sub-pixel precision is not needed. */
  renderJulia(
    cRe: number,
    cIm: number,
    size: number,
  ): Promise<MandelbrotResponse> {
    const { config } = this.map;
    return this.run({
      type: "julia",
      payload: {
        cRe,
        cIm,
        maxIterations: config.maxIterations,
        power: config.power,
        imageWidth: size,
        imageHeight: size,
        smoothColoring: config.smoothColoring,
        includeValues: true,
        coloring: coloringOptions(config),
      },
    });
  }

  /** Renders the region and returns the full worker response: the RGBA
   * image, the escaped-pixel iteration range, the precision tier, and (with
   * `includeValues`) the per-pixel smoothed escape values, `Infinity` for
   * interior pixels, that recoloring consumes. */
  async renderRegion(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
    options?: RenderOptions,
  ): Promise<MandelbrotResponse> {
    return this.run({
      type: "calculate",
      payload: this.buildPayload(bounds, imageWidth, imageHeight, options),
    });
  }

  /** Renders one tile of an animation's layers and returns the RGBA bytes of
   * the frame pieces it covers (see frameLayers.ts). */
  async renderLayerTile(
    bounds: TileRect,
    tile: LayerTile,
    colorings: FrameColoring[],
    frameWidth: number,
    frameHeight: number,
  ): Promise<Uint8Array[]> {
    const pixelRatio =
      this.viewPixelRatio(frameWidth, frameHeight) * widestDensity(tile);
    return this.run({
      type: "layerTile",
      payload: {
        render: this.buildPayload(bounds, tile.columns, tile.rows, {
          includeValues: true,
          includeImage: false,
          // Only the coloring method matters here: the pieces are colored
          // from the escape values. The fixed-palette methods color the
          // tile's own image regardless, so leave out the adjustments that
          // are slow to apply.
          coloring: {
            ...colorings[0].coloring,
            shiftHueAmount: 0,
            saturateAmount: 0,
            lightenAmount: 0,
          },
          pixelRatio,
        }),
        tile,
        colorings,
        frameWidth,
        frameHeight,
      },
    });
  }

  /** Re-applies a palette to previously rendered escape values, returning the
   * new RGBA bytes — the same worker path the tile layer uses to recolor
   * cached tiles without re-rendering. */
  recolor(
    values: Float32Array,
    coloring: ColoringOptions,
  ): Promise<Uint8Array> {
    return this.run({ type: "recolor", payload: { values, coloring } });
  }

  /** The picture for a square thumbnail, its palette fitted to its own
   * iteration range as the tile layer fits the view's, and equalized over its
   * own values: the map's fit describes the view, not the thumbnail (see
   * standaloneColoring). A render without escape values or escaped pixels
   * keeps its colors. */
  async fitThumbnail(
    response: MandelbrotResponse,
    size: number,
    keepMethodFlags: boolean,
  ): Promise<ImageData> {
    const { config } = this.map;
    const stats = measureRender(response, size, size);
    if (!stats || !response.values) {
      return imageDataFrom(response.image, size, size);
    }
    const coloring = standaloneColoring(config, {
      keepMethodFlags,
      window: stats.fitted,
      paletteCdf: buildPaletteCdf(
        stats,
        stats.fitted,
        config.histogramColoring / 100,
      ),
    });
    const image = await this.recolor(response.values, coloring);
    return imageDataFrom(image, size, size);
  }
}

export default RegionRenderer;
