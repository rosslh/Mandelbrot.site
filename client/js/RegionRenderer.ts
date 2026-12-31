import type MandelbrotMap from "./MandelbrotMap";
import type { TilePosition } from "./MandelbrotMap";
import { coloringOptions } from "./config";
import type { KeyframeTile } from "./keyframes";
import {
  CalculateRequest,
  ColoringOptions,
  DistanceEstimateRequest,
  DistanceEstimateResponse,
  FrameColoring,
  JuliaRequest,
  KeyframeTileRequest,
  KeyframeTileResponse,
  MandelbrotResponse,
  NucleusRequest,
  NucleusResponse,
  PeriodRequest,
  PeriodResponse,
  RecolorRequest,
  RecolorResponse,
  TileRect,
  TileRenderPayload,
} from "./protocol";

/** An explicit coordinate frame for a render: the world origin (as
 * arbitrary-precision decimal strings) and deep-zoom offset the payload's tile
 * bounds are relative to. Renders that target a fixed absolute region of the
 * plane — like the minimap's full-set view — pass one instead of inheriting
 * the map's frame, which wanders with the view and whose deep-zoom scaling
 * would underflow a shallow region's coordinates. */
export type RenderFrame = {
  originRe: string;
  originIm: string;
  zoomOffset: number;
};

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

  /** Snapshots the current render parameters for the given region. Taken at
   * build time rather than when the pool gets to the task: auto palette
   * adjustment mutates the config as background tiles finish, and an export
   * whose columns straddle such a refit comes out with two different color
   * mappings. The optional `frame` pins the bounds to an explicit origin and
   * zoom offset instead of the map's current ones; the appearance settings
   * still come from the map either way. The optional `coloring` overrides the
   * palette mapping entirely: consumers that manage their own palette (the
   * zoom animator, which colors frames whose iteration counts are not the
   * on-screen view's; the image export, whose columns must all share the
   * mapping resolved when it started) pass one so the render does not inherit
   * the map's live viewport-global table. The optional `pixelRatio` is
   * how many render pixels span one displayed pixel (see
   * TileRenderPayload.pixelRatio); omitted means 1. The optional
   * `maxIterations` replaces the map's iteration cap, for renders whose view
   * does not need the on-screen one's (the minimap). */
  buildPayload(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
    includeValues: boolean,
    frame?: RenderFrame,
    coloring?: ColoringOptions,
    pixelRatio?: number,
    maxIterations: number = this.map.config.maxIterations,
  ): TileRenderPayload {
    return {
      // Only set when given: the wasm deserializer defaults a missing field
      // to 1, and a present-but-undefined one is not "missing".
      ...(pixelRatio === undefined ? {} : { pixelRatio }),
      includeValues,
      originRe: frame ? frame.originRe : this.map.origin.re,
      originIm: frame ? frame.originIm : this.map.origin.im,
      bounds,
      zoomOffset: frame ? frame.zoomOffset : this.map.zoomOffset,
      maxIterations,
      power: this.map.config.power,
      imageWidth,
      imageHeight,
      smoothColoring: this.map.config.smoothColoring,
      // By default the viewport's equalization table rides along (histogram
      // coloring), so a fresh render matches a recolor of cached values
      // byte-for-byte and all tiles share one viewport-global mapping. An
      // explicit `coloring` opts out of that shared table (see above).
      coloring:
        coloring ?? coloringOptions(this.map.config, this.map.paletteCdf),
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

    const request: CalculateRequest = {
      type: "calculate",
      payload: this.buildPayload(bounds, 1, 1, false),
    };

    const response = (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as MandelbrotResponse;

    return response.maxIter;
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
    const request: DistanceEstimateRequest = {
      type: "distanceEstimate",
      payload: {
        originRe: this.map.origin.re,
        originIm: this.map.origin.im,
        tileX: position.x,
        tileY: position.y,
        tileZoom: zoom,
        zoomOffset: this.map.zoomOffset,
        maxIterations: this.map.config.maxIterations,
        power: this.map.config.power,
      },
    };

    const distance = (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as DistanceEstimateResponse;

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
    const request: PeriodRequest = {
      type: "period",
      payload: {
        originRe: this.map.origin.re,
        originIm: this.map.origin.im,
        tileX: position.x,
        tileY: position.y,
        tileZoom: zoom,
        zoomOffset: this.map.zoomOffset,
        maxIterations: this.map.config.maxIterations,
        power: this.map.config.power,
      },
    };

    const period = (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as PeriodResponse;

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
  ): Promise<NucleusResponse> {
    const request: NucleusRequest = {
      type: "minibrotNucleus",
      payload: {
        originRe: this.map.origin.re,
        originIm: this.map.origin.im,
        tileX: position.x,
        tileY: position.y,
        tileZoom: zoom,
        zoomOffset: this.map.zoomOffset,
        maxIterations: this.map.config.maxIterations,
        power: this.map.config.power,
        viewRadius,
      },
    };

    return (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as NucleusResponse;
  }

  /** Renders a Julia set thumbnail for the parameter `c = (cRe, cIm)` under
   * the cursor (issue #12), returning the full worker response for a
   * `size x size` image (RGBA bytes, iteration range, and — when
   * `includeValues` is set — the per-pixel escape values the panel's palette
   * refit recolors from). Uses the map's current palette, iteration cap,
   * power, and appearance settings — read at call time, like the tile
   * renderer — so the preview matches the fractal on screen. `c` is an
   * ordinary f64: Julia sets live within `|c| < 2`, far inside f64 precision,
   * so the cursor's deep-zoom sub-pixel precision is not needed for the
   * parameter. */
  async renderJulia(
    cRe: number,
    cIm: number,
    size: number,
    includeValues: boolean,
  ): Promise<MandelbrotResponse> {
    const request: JuliaRequest = {
      type: "julia",
      payload: {
        cRe,
        cIm,
        maxIterations: this.map.config.maxIterations,
        power: this.map.config.power,
        imageWidth: size,
        imageHeight: size,
        smoothColoring: this.map.config.smoothColoring,
        includeValues,
        coloring: coloringOptions(this.map.config),
      },
    };

    return (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as MandelbrotResponse;
  }

  /** Renders the region and returns the full worker response: the RGBA
   * image, the escaped-pixel iteration range, the precision tier, and (when
   * `includeValues` is set) the per-pixel smoothed escape values that
   * recoloring consumes. The optional `frame` pins the bounds to an explicit
   * origin and zoom offset instead of the map's current ones; the optional
   * `coloring` overrides the palette mapping instead of inheriting the map's
   * viewport-global one, the optional `pixelRatio` sets the displayed-pixel
   * scale, and the optional `maxIterations` replaces the map's iteration cap
   * (see buildPayload). */
  async renderRegion(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
    includeValues: boolean,
    frame?: RenderFrame,
    coloring?: ColoringOptions,
    pixelRatio?: number,
    maxIterations?: number,
  ): Promise<MandelbrotResponse> {
    const request: CalculateRequest = {
      type: "calculate",
      payload: this.buildPayload(
        bounds,
        imageWidth,
        imageHeight,
        includeValues,
        frame,
        coloring,
        pixelRatio,
        maxIterations,
      ),
    };

    return (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as MandelbrotResponse;
  }

  /** Renders the region only to measure its escape values: the response's
   * image is empty. For the standard coloring method. */
  async measureRegion(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
  ): Promise<MandelbrotResponse> {
    const request: CalculateRequest = {
      type: "calculate",
      payload: {
        ...this.buildPayload(bounds, imageWidth, imageHeight, true),
        includeImage: false,
      },
    };

    return (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as MandelbrotResponse;
  }

  /** Renders one tile of an animation keyframe and returns the RGB bytes of
   * the frame pieces it covers (see keyframes.ts). `pixelRatio` is how many
   * samples span one displayed pixel at the keyframe's zoom. */
  async renderKeyframeTile(
    bounds: TileRect,
    tile: KeyframeTile,
    colorings: FrameColoring[],
    frameWidth: number,
    frameHeight: number,
    pixelRatio: number,
  ): Promise<KeyframeTileResponse> {
    const request: KeyframeTileRequest = {
      type: "keyframeTile",
      payload: {
        render: {
          ...this.buildPayload(
            bounds,
            tile.columns,
            tile.rows,
            true,
            undefined,
            // Only the coloring method matters here: the pieces are colored
            // from the escape values. The fixed-palette methods color the
            // tile's own image regardless, so leave out the adjustments that
            // are slow to apply.
            {
              ...colorings[0].coloring,
              shiftHueAmount: 0,
              saturateAmount: 0,
              lightenAmount: 0,
            },
            pixelRatio,
          ),
          includeImage: false,
        },
        tile,
        colorings,
        frameWidth,
        frameHeight,
      },
    };

    return (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as KeyframeTileResponse;
  }

  /** Re-applies a palette to previously rendered escape values, returning the
   * new RGBA bytes — the same worker path the tile layer uses to recolor
   * cached tiles without re-rendering. */
  async recolor(
    values: Float32Array,
    coloring: ColoringOptions,
  ): Promise<Uint8Array> {
    const request: RecolorRequest = {
      type: "recolor",
      payload: { values, coloring },
    };

    return (await this.map.pool.queue((workerTask) =>
      workerTask(request),
    )) as RecolorResponse;
  }

  /** Renders the region and returns only its per-pixel smoothed escape values
   * (row-major, `imageHeight * imageWidth` floats; `Infinity` for interior
   * pixels), skipping the colorized image. Used by the raw-data export, which
   * needs the numbers the tile layer normally caches for recoloring rather
   * than the RGBA bytes. */
  async renderValues(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
    pixelRatio?: number,
  ): Promise<Float32Array> {
    const response = await this.renderRegion(
      bounds,
      imageWidth,
      imageHeight,
      true,
      undefined,
      undefined,
      pixelRatio,
    );

    if (!response.values) {
      throw new Error("Render did not return escape values");
    }

    return response.values;
  }

  /** Renders the region to an offscreen canvas (no escape values, no tile
   * cache entry — pure pixels for export-style consumers). The optional
   * `coloring` overrides the palette mapping instead of inheriting the map's
   * viewport-global one (see buildPayload), and the optional `pixelRatio`
   * sets the displayed-pixel scale. */
  async renderToCanvas(
    bounds: TileRect,
    imageWidth: number,
    imageHeight: number,
    coloring?: ColoringOptions,
    pixelRatio?: number,
  ): Promise<HTMLCanvasElement> {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");

    if (!context) {
      throw new Error("Failed to get canvas context");
    }

    canvas.width = imageWidth;
    canvas.height = imageHeight;

    const response = await this.renderRegion(
      bounds,
      imageWidth,
      imageHeight,
      false,
      undefined,
      coloring,
      pixelRatio,
    );

    const imageData = new ImageData(
      Uint8ClampedArray.from(response.image),
      imageWidth,
      imageHeight,
    );
    context.putImageData(imageData, 0, 0);

    return canvas;
  }
}

export default RegionRenderer;
