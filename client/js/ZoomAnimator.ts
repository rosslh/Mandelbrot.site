import { deliverFile } from "./fileDelivery";
import type MandelbrotMap from "./MandelbrotMap";
import { fittedCdfForRender, fittedRangeForRender } from "./TileCache";
import {
  AnimationSpec,
  buildViewRects,
  frameCount,
  frameZoomLevels,
  FULL_SET_EFFECTIVE_ZOOM,
} from "./animationFrames";
import { coloringOptions, MandelbrotConfig } from "./config";
import {
  keyframeTileBounds,
  keyframeTiles,
  planKeyframes,
  type FramePiece,
  type Keyframe,
  type KeyframeTile,
} from "./keyframes";
import type { FrameColoring, MandelbrotResponse, TileRect } from "./protocol";
import { buildSteadyMapping, SteadyMapping } from "./steadyColors";
import { pickVideoEncoding } from "./videoEncoding";

// Roughly how many frames each palette anchor covers when refitting the
// auto-palette range across a zoom (see buildFrameRanges). Anchors are spaced
// far enough apart that per-frame percentile-clip jitter averages out, yet
// dense enough to track the genuine growth of the iteration range with depth.
const FRAMES_PER_PALETTE_ANCHOR = 12;

// The steady mapping is measured before any frame is colored, on small
// renders sampled across the zoom: dense enough that consecutive samples
// overlap heavily, small enough that a whole sweep of them costs about as
// much as a few full-size frames.
const STEADY_SAMPLES_PER_ZOOM_LEVEL = 4;
const STEADY_SAMPLE_LONG_SIDE = 256;

// With adaptive colors every frame's distribution is measured on its own
// smaller render, before the frame itself is drawn. Large enough that chance
// differences between consecutive frames stay below one color step.
const ADAPTIVE_SAMPLE_LONG_SIDE = 640;

// The palette fit is measured on renders of at most this size, so that a large
// video does not wait on full-size ones. Much smaller would be noisy: where
// few pixels reach the high counts, the top of the range at 640 is up to 13%
// off a 1920 render's, against 2% at this size.
const RANGE_SAMPLE_LONG_SIDE = 1280;

/** A palette's escaped-iteration window; structurally the same as TileCache's
 * internal detected range. */
type PaletteRange = { min: number; max: number };

export type AnimationProgress = {
  // Which phase the run is in, for the modal's status label.
  phase: "preparing" | "rendering" | "encoding";
  // 0..1 completion: of the measurements while preparing, and of everything
  // after them (rendering and encoding, which overlap) from then on.
  fraction: number;
  frame: number;
  totalFrames: number;
};

/** Thrown when the user cancels an in-progress animation. Callers treat it as
 * a benign abort rather than an error. */
export class AnimationCancelledError extends Error {
  constructor() {
    super("Animation cancelled");
    this.name = "AnimationCancelledError";
  }
}

/** Renders a view, scaled to fit `longSide`, for its escape values. */
type MeasureView = (
  view: TileRect,
  longSide: number,
) => Promise<{ response: MandelbrotResponse; width: number; height: number }>;

/** A frame being assembled from the pieces its keyframe tiles return. */
type PartialFrame = {
  pixels: Uint8ClampedArray<ArrayBuffer>;
  piecesLeft: number;
};

/** Hands finished frames from the renderer, which completes them out of order,
 * to the encoder, which takes them in sequence. */
class FrameHandoff {
  private frames = new Map<number, ImageBitmap>();
  private waiting = new Map<
    number,
    { resolve: (frame: ImageBitmap) => void; reject: (error: unknown) => void }
  >();
  private failure: { error: unknown } | null = null;

  put(index: number, frame: ImageBitmap) {
    const waiting = this.waiting.get(index);
    if (waiting) {
      this.waiting.delete(index);
      waiting.resolve(frame);
    } else {
      this.frames.set(index, frame);
    }
  }

  /** Resolves to the frame once it is there; the caller then owns it. */
  take(index: number): Promise<ImageBitmap> {
    const frame = this.frames.get(index);
    if (frame) {
      this.frames.delete(index);
      return Promise.resolve(frame);
    }
    if (this.failure) {
      return Promise.reject(this.failure.error);
    }
    return new Promise((resolve, reject) => {
      this.waiting.set(index, { resolve, reject });
    });
  }

  /** Rendering failed, so the missing frames will never arrive. */
  fail(error: unknown) {
    this.failure = { error };
    for (const { reject } of this.waiting.values()) {
      reject(error);
    }
    this.waiting.clear();
  }

  /** Frees the frames nobody took. */
  close() {
    for (const frame of this.frames.values()) {
      frame.close();
    }
    this.frames.clear();
  }
}

/** Generates a zoom animation (issue #13) as a downloadable video. Renders
 * oversampled keyframes in tiles on the shared worker pool — reusing the
 * exact tile pipeline (and thus its perturbation/precision handling at deep
 * zoom) via `RegionRenderer` — and has the workers average them down into the
 * video's frames (see keyframes.ts). The browser encodes the frames as they
 * are finished (see videoEncoding.ts). Tiles render concurrently, enough in flight
 * to keep every pool worker busy; the expensive per-pixel work happens on the
 * worker pool, off the main thread. Progress is reported per tile and the run
 * can be cancelled between tiles. */
class ZoomAnimator {
  private map: MandelbrotMap;
  private cancelled = false;
  // Set when the encoder fails, which makes further rendering pointless.
  private encodingFailed = false;

  constructor(map: MandelbrotMap) {
    this.map = map;
  }

  /** Requests cancellation of the in-progress run; it aborts at the next tile
   * boundary and rejects with `AnimationCancelledError`. */
  cancel() {
    this.cancelled = true;
  }

  private throwIfCancelled() {
    if (this.cancelled) {
      throw new AnimationCancelledError();
    }
  }

  /** Renders and downloads the animation for `spec`. The current view is the
   * animation's target (the deepest frame); the fixed origin and zoom offset
   * come from the map at call time, so deep-zoom precision matches the tiles on
   * screen. Reports progress via `onProgress`. */
  async generate(
    spec: AnimationSpec,
    onProgress: (progress: AnimationProgress) => void,
  ): Promise<void> {
    this.cancelled = false;
    this.encodingFailed = false;
    // Every frame is colored and labeled from this point-in-time copy: the
    // run keeps renders in flight for its whole duration while the live
    // config is rewritten under it (the auto palette fit as visible tiles
    // settle, navigation on moveend), and a frame that read the config late
    // would color differently than one that read it early.
    const config = this.map.configSnapshot();
    const screenCdf = this.map.paletteCdf;

    const targetZoom = this.map.effectiveZoom;
    const targetView = this.map.mapBoundsInTileSpace;
    const zoomOffset = this.map.zoomOffset;
    const viewsAt = (zooms: number[]) =>
      buildViewRects(spec, targetView, targetZoom, zoomOffset, zooms);
    const frameZooms = frameZoomLevels(spec, targetZoom);
    const rects = viewsAt(frameZooms);
    const total = frameCount(spec);

    // Settled before rendering, which can take minutes, so an unsupported
    // size fails right away. After the view is captured above, because this
    // waits and the view could move meanwhile.
    const encodeVideo = await pickVideoEncoding(spec);
    if (!encodeVideo) {
      throw new Error("This browser cannot make a video of this size.");
    }
    this.throwIfCancelled();

    const coloring = coloringOptions(config);
    const standardPalette = !coloring.distanceEstimate && !coloring.atomDomain;

    // Histogram coloring (the color-mapping slider), with adaptive colors:
    // each standard-mode frame is equalized against its own escape-value distribution over its
    // effective window (the per-frame window derived below) — exactly as the
    // live view rebuilds its CDF for whatever it currently shows at that
    // depth (it does so per moveend in manual-window mode too, not just when
    // auto-fitting). The strength (0 linear .. 1 fully equalized) blends the
    // per-frame table toward the identity; the fixed-palette modes normalize
    // to a fixed 0..1 domain and are never equalized. A per-frame table
    // rather than an anchor-interpolated one is correct here and does not
    // flash: the anchoring that smooths the window fit guards against the
    // percentile clip snapping to bucket edges frame to frame, but the CDF is
    // a smooth cumulative integral of the whole distribution with sub-bucket
    // interpolation and no such threshold, so near-identical adjacent frames
    // yield near-identical tables — and the one input that did jitter, the
    // window, is still supplied by the smoothed anchor fit.
    const equalizeStrength =
      standardPalette && config.histogramColoring > 0
        ? config.histogramColoring / 100
        : 0;

    // Steady colors replace those per-frame tables with one mapping shared by
    // the whole run, so a point keeps its color as the camera moves. The
    // slider still blends toward each frame's linear window; fully equalized,
    // the windows drop out and needn't be measured.
    const steady = spec.colors === "steady" && equalizeStrength > 0;

    // Palette windows: the config's window describes the deep target view's
    // iteration counts, which dwarf a shallow frame's — held fixed across the
    // sweep it clamps most frames to one end of the palette (a zoom-in would
    // open nearly flat). So every multi-frame standard-palette animation
    // measures the smoothed fitted range across the sweep (buildFrameRanges)
    // and colors each frame to a window derived from it: the fitted range
    // itself in auto palette mode (what the live view would fit at that
    // depth), or in manual mode the user's window re-expressed as the same
    // slice of each frame's range (relativeManualRanges). The fixed-palette
    // modes normalize to 0..1 and need no windows. A single-frame animation
    // is the target view itself: auto mode still measures its own fit, while
    // the manual window already applies exactly as configured. Steady colors
    // treat an auto-fitted window like a manual one: the fit on screen and
    // the target frame's own can differ slightly (their shapes do), and the
    // steady mapping is anchored to the one on screen.
    const measureRanges =
      standardPalette &&
      (config.paletteAutoFit || total > 1) &&
      !(steady && equalizeStrength >= 1);

    const rangeFrames = measureRanges ? rangeAnchorFrames(total) : [];
    const steadyFrames = steady ? steadySampleFrames(total, targetZoom) : [];
    const adaptiveFrames = !steady && equalizeStrength > 0 ? total : 0;
    const samplesIn = (longSide: number) => {
      const { width, height } = sampleSize(spec, longSide);
      return width * height;
    };
    const samplesToMeasure =
      rangeFrames.length * samplesIn(RANGE_SAMPLE_LONG_SIDE) +
      steadyFrames.length * samplesIn(STEADY_SAMPLE_LONG_SIDE) +
      adaptiveFrames * samplesIn(ADAPTIVE_SAMPLE_LONG_SIDE);
    let measuredSamples = 0;
    const measure = async (rect: TileRect, longSide: number) => {
      const { width, height } = sampleSize(spec, longSide);
      const response = await this.map.regionRenderer.measureRegion(
        rect,
        width,
        height,
      );
      measuredSamples += width * height;
      onProgress({
        phase: "preparing",
        fraction: measuredSamples / samplesToMeasure,
        frame: 0,
        totalFrames: total,
      });
      return { response, width, height };
    };

    const [fittedRanges, steadyMapping] = await Promise.all([
      measureRanges ? this.buildFrameRanges(rects, rangeFrames, measure) : null,
      steady
        ? this.measureSteadyMapping(
            rects,
            steadyFrames,
            config,
            screenCdf,
            equalizeStrength,
            measure,
          )
        : null,
    ]);
    const frameRanges =
      fittedRanges === null
        ? null
        : config.paletteAutoFit && !steady
          ? fittedRanges
          : this.relativeManualRanges(
              fittedRanges,
              config,
              spec.kind === "in" ? total - 1 : 0,
            );
    this.throwIfCancelled();

    const colorings = await this.frameColorings(
      rects,
      frameRanges,
      equalizeStrength,
      config,
      steadyMapping,
      measure,
    );
    this.throwIfCancelled();

    // Render the keyframes and assemble every frame from them, encoding the
    // frames as they are finished. Besides saving the time encoding would take
    // at the end, this keeps only a few frames in memory.
    const frames = new FrameHandoff();
    let rendered = { fraction: 0, frames: 0 };
    let encodedFrames = 0;
    const reportProgress = () => {
      const isRendering = rendered.fraction < 1;
      onProgress({
        phase: isRendering ? "rendering" : "encoding",
        // Rendering is the bulk of the work; give it 90% of the bar.
        fraction: rendered.fraction * 0.9 + (encodedFrames / total) * 0.1,
        frame: isRendering ? rendered.frames : encodedFrames,
        totalFrames: total,
      });
    };
    try {
      const keyframes = planKeyframes(frameZooms, spec.quality);
      const rendering = this.renderFrames(
        spec,
        keyframes,
        viewsAt(keyframes.map(({ zoom }) => zoom)),
        colorings,
        frames,
        (fraction, finishedFrames) => {
          rendered = { fraction, frames: finishedFrames };
          reportProgress();
        },
      ).catch((error: unknown) => {
        frames.fail(error);
        throw error;
      });
      const encoding = encodeVideo({
        spec,
        takeFrame: (index) => frames.take(index),
        frameCount: total,
        onFrame: (encoded) => {
          encodedFrames = encoded;
          reportProgress();
        },
        throwIfCancelled: () => this.throwIfCancelled(),
      }).catch((error: unknown) => {
        this.encodingFailed = true;
        throw error;
      });
      // Whichever fails stops the other one; wait for both, so nothing is
      // left running when this returns.
      await Promise.allSettled([rendering, encoding]);
      await rendering;
      const { blob, extension } = await encoding;
      deliverFile(blob, this.buildFilename(extension, config));
    } finally {
      frames.close();
    }
  }

  /** How each frame is colored, from the run's config snapshot.
   *
   * A frame with no per-frame window that also doesn't equalize (a
   * single-frame manual-palette animation at linear strength, a frame whose
   * range measurement found no escaped pixels, or a normalized fixed-palette
   * mode) is colored straight from the config palette. It never picks up the
   * map's viewport-global equalization table: that table is fit to the
   * on-screen target view and would miscolor every shallower frame.
   *
   * Otherwise the frame is colored over its effective window: the per-frame
   * range from generate (the smoothed fitted range in auto palette mode, the
   * relative manual slice otherwise) or, when that is null, the user's fixed
   * window. When `strength` is above 0 it also carries a
   * histogram-equalization table built from the frame's own values over that
   * window, so recorded frames equalize per depth exactly like the live view
   * — see `equalizeStrength` in generate for why a per-frame table is used. A
   * `steadyMapping` replaces that table with the one shared by every
   * frame. */
  private async frameColorings(
    rects: TileRect[],
    frameRanges: (PaletteRange | null)[] | null,
    strength: number,
    config: MandelbrotConfig,
    steadyMapping: SteadyMapping | null,
    measure: MeasureView,
  ): Promise<FrameColoring[]> {
    const coloring = coloringOptions(config);
    const steady = steadyMapping ? { mapping: steadyMapping, strength } : null;
    // Shared by the frames without a window of their own, which lets the
    // workers reuse its colors.
    const configured: FrameColoring = { coloring, steady };
    const overRange = (range: PaletteRange | null): FrameColoring =>
      range === null
        ? configured
        : {
            coloring: {
              ...coloring,
              paletteMinIter: range.min,
              paletteMaxIter: range.max,
            },
            steady,
          };
    const rangeOf = (index: number) => frameRanges?.[index] ?? null;

    if (steady || strength === 0) {
      return rects.map((_, index) => overRange(rangeOf(index)));
    }

    const colorings: FrameColoring[] = new Array(rects.length);
    await this.runConcurrently(rects.length, async (index) => {
      const { response, width, height } = await measure(
        rects[index],
        ADAPTIVE_SAMPLE_LONG_SIDE,
      );
      const frame = overRange(rangeOf(index));
      const window = {
        min: frame.coloring.paletteMinIter,
        max: frame.coloring.paletteMaxIter,
      };
      // Null (linear, no table) when the frame has no escaped mass in the
      // window.
      const cdf = fittedCdfForRender(response, width, height, window, strength);
      colorings[index] = cdf
        ? {
            coloring: { ...frame.coloring, paletteCdf: Array.from(cdf) },
            steady: null,
          }
        : frame;
    });
    return colorings;
  }

  /** Runs `task` for every index below `count`, in order, with enough in
   * flight to keep the pool busy: one per pool worker plus a spare, which
   * covers the main-thread gaps between tasks. Stops early when cancelled or
   * when a task or the encoder fails, and settles only once nothing is in flight. */
  private async runConcurrently(
    count: number,
    task: (index: number) => Promise<void>,
  ): Promise<void> {
    let nextIndex = 0;
    let failed = false;
    let failure: unknown;
    const runner = async () => {
      while (
        !failed &&
        !this.cancelled &&
        !this.encodingFailed &&
        nextIndex < count
      ) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          await task(index);
        } catch (error) {
          failure = failed ? failure : error;
          failed = true;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(count, this.map.poolSize + 1) }, runner),
    );
    this.throwIfCancelled();
    if (failed) {
      throw failure;
    }
  }

  /** Renders the keyframes tile by tile and assembles the frames from the
   * pieces that come back, handing them over as they are finished. Tiles run
   * in the order the video passes their depth, so only frames around the
   * current depth are partly assembled at any time, and the encoder can keep
   * up with the renderer. */
  private async renderFrames(
    spec: AnimationSpec,
    keyframes: Keyframe[],
    views: TileRect[],
    colorings: FrameColoring[],
    frames: FrameHandoff,
    onProgress: (fraction: number, finishedFrames: number) => void,
  ): Promise<void> {
    const { width, height } = spec;
    const renderer = this.map.regionRenderer;
    const viewRatio = renderer.viewPixelRatio(width, height);

    const tiles: { tile: KeyframeTile; view: TileRect }[] = keyframes.flatMap(
      (keyframe, index) =>
        keyframeTiles(keyframe, width, height).map((tile) => ({
          tile,
          view: views[index],
        })),
    );
    if (spec.kind === "out") {
      tiles.reverse();
    }
    const pieceCounts: number[] = new Array(colorings.length).fill(0);
    let totalSamples = 0;
    for (const { tile } of tiles) {
      totalSamples += tile.columns * tile.rows;
      for (const { frame } of tile.pieces) {
        pieceCounts[frame] += 1;
      }
    }

    const partial = new Map<number, PartialFrame>();
    let finishedFrames = 0;
    let finishedSamples = 0;
    await this.runConcurrently(tiles.length, async (index) => {
      const { tile, view } = tiles[index];
      const pieces = await renderer.renderKeyframeTile(
        keyframeTileBounds(tile, view, width, height),
        tile,
        tile.pieces.map(({ frame }) => colorings[frame]),
        width,
        height,
        viewRatio * tile.density,
      );

      for (let i = 0; i < pieces.length; i++) {
        const piece = tile.pieces[i];
        let target = partial.get(piece.frame);
        if (!target) {
          target = {
            pixels: new Uint8ClampedArray(width * height * 4),
            piecesLeft: pieceCounts[piece.frame],
          };
          partial.set(piece.frame, target);
        }
        addPiece(target.pixels, width, piece, pieces[i]);
        target.piecesLeft -= 1;
        if (target.piecesLeft === 0) {
          partial.delete(piece.frame);
          frames.put(
            piece.frame,
            await createImageBitmap(
              new ImageData(target.pixels, width, height),
            ),
          );
          finishedFrames += 1;
        }
      }
      finishedSamples += tile.columns * tile.rows;
      onProgress(finishedSamples / totalSamples, finishedFrames);
    });
  }

  /** Builds the run's shared color mapping (see steadyColors.ts) from the
   * on-screen mapping and small renders of `sampledFrames`. */
  private async measureSteadyMapping(
    rects: TileRect[],
    sampledFrames: number[],
    config: MandelbrotConfig,
    screenCdf: Float32Array | null,
    strength: number,
    measure: MeasureView,
  ): Promise<SteadyMapping> {
    const samples: (Float32Array | null)[] = new Array(
      sampledFrames.length,
    ).fill(null);
    await this.runConcurrently(sampledFrames.length, async (sample) => {
      const { response } = await measure(
        rects[sampledFrames[sample]],
        STEADY_SAMPLE_LONG_SIDE,
      );
      samples[sample] = response.values;
    });

    return buildSteadyMapping(
      { min: config.paletteMinIter, max: config.paletteMaxIter },
      screenCdf,
      strength,
      samples.flatMap((values) => (values ? [values] : [])),
    );
  }

  /** The smoothed auto-palette range for every frame. The fitted iteration
   * range grows with zoom depth but a per-frame fit also jitters (the
   * percentile clip lands in different histogram buckets frame to frame),
   * which is what flashes. So the range is measured only at anchor frames
   * spread across the sweep — far enough apart that jitter averages out — and
   * log-interpolated between them (iteration counts grow geometrically with
   * depth, so the window is smooth in log space). Frames are evenly spaced in
   * log-magnification, so the frame index is a faithful interpolation axis.
   * Entries are null where no anchor escaped (all-interior); frameColorings then
   * falls back to the config palette, which is moot for a solid interior. */
  private async buildFrameRanges(
    rects: TileRect[],
    anchorFrames: number[],
    measure: MeasureView,
  ): Promise<(PaletteRange | null)[]> {
    const total = rects.length;
    const anchors = anchorFrames.map((index) => ({
      index,
      range: null as PaletteRange | null,
    }));
    await this.runConcurrently(anchors.length, async (anchor) => {
      const { response, width, height } = await measure(
        rects[anchors[anchor].index],
        RANGE_SAMPLE_LONG_SIDE,
      );
      // Null when the frame has no escaped pixels.
      anchors[anchor].range = fittedRangeForRender(response, width, height);
    });

    // Drop anchors with no escaped pixels; interpolate across what remains.
    const fitted = anchors.filter(
      (anchor): anchor is { index: number; range: PaletteRange } =>
        anchor.range !== null,
    );
    const ranges: (PaletteRange | null)[] = new Array(total).fill(null);
    if (fitted.length === 0) {
      return ranges;
    }
    for (let index = 0; index < total; index++) {
      ranges[index] = interpolatePaletteRange(fitted, index);
    }
    return ranges;
  }

  /** Re-expresses the user's manual palette window for every frame as the
   * same slice of that frame's fitted iteration range. The window's absolute
   * bounds describe the target view's iteration counts; at shallower depths
   * the escaped values live orders of magnitude lower, so applying the
   * absolute bounds across the sweep would clamp most frames to one end of
   * the palette. What travels instead is the window's intent — which slice
   * of the distribution to color: the bounds become fractions of the target
   * frame's fitted range, and those fractions are applied to every frame's
   * (anchor-smoothed) range. At the target frame the fractions reproduce the
   * user's window exactly, so the animation meets the live view; fractions
   * outside [0, 1] (a window wider than the fitted range) carry through
   * linearly. Frames with no fitted range — and every frame, when the target
   * frame's own range is missing or degenerate — fall back to null, i.e. the
   * absolute window (frameColorings' fallback). */
  private relativeManualRanges(
    fittedRanges: (PaletteRange | null)[],
    config: MandelbrotConfig,
    targetIndex: number,
  ): (PaletteRange | null)[] {
    const target = fittedRanges[targetIndex];
    if (!target || target.max <= target.min) {
      return fittedRanges.map((): PaletteRange | null => null);
    }

    const span = target.max - target.min;
    const low = (config.paletteMinIter - target.min) / span;
    const high = (config.paletteMaxIter - target.min) / span;

    return fittedRanges.map((range) => {
      if (!range) {
        return null;
      }
      const frameSpan = range.max - range.min;
      const min = Math.round(range.min + low * frameSpan);
      const max = Math.round(range.min + high * frameSpan);
      return { min, max: Math.max(max, min + 1) };
    });
  }

  private buildFilename(extension: string, config: MandelbrotConfig): string {
    // Deep-zoom coordinates can be hundreds of digits; keep filenames sane,
    // matching the image export's truncation.
    const truncate = (value: string) =>
      value.length > 24 ? value.slice(0, 24) : value;
    const { re, im, zoom } = config;
    return `mandelbrot${Date.now()}_r${truncate(re)}_im${truncate(
      im,
    )}_z${zoom}_zoom.${extension}`;
  }
}

/** The frames whose palette range is measured (see buildFrameRanges). */
function rangeAnchorFrames(total: number): number[] {
  return evenlySpacedIndices(
    total,
    Math.round(total / FRAMES_PER_PALETTE_ANCHOR) + 1,
  );
}

/** The frames the steady mapping is measured on. Their number follows depth
 * rather than frame count: a longer video covers the same iteration counts,
 * just more slowly. */
function steadySampleFrames(total: number, targetZoom: number): number[] {
  const levels = Math.abs(targetZoom - FULL_SET_EFFECTIVE_ZOOM);
  return evenlySpacedIndices(
    total,
    Math.ceil(levels * STEADY_SAMPLES_PER_ZOOM_LEVEL) + 1,
  );
}

/** The video's size, scaled down to at most `longSide`, for renders that only
 * measure a frame. */
function sampleSize(
  spec: AnimationSpec,
  longSide: number,
): { width: number; height: number } {
  const scale = Math.min(1, longSide / Math.max(spec.width, spec.height));
  return {
    width: Math.max(1, Math.round(spec.width * scale)),
    height: Math.max(1, Math.round(spec.height * scale)),
  };
}

/** Adds a piece's RGB bytes to a frame's RGBA pixels. Pieces from two
 * keyframes can overlap; their bytes are already scaled to add up. */
function addPiece(
  pixels: Uint8ClampedArray,
  frameWidth: number,
  piece: FramePiece,
  bytes: Uint8ClampedArray,
) {
  let source = 0;
  for (let row = 0; row < piece.height; row++) {
    let target = ((piece.y + row) * frameWidth + piece.x) * 4;
    for (let column = 0; column < piece.width; column++) {
      pixels[target] += bytes[source];
      pixels[target + 1] += bytes[source + 1];
      pixels[target + 2] += bytes[source + 2];
      pixels[target + 3] = 255;
      source += 3;
      target += 4;
    }
  }
}

/** About `count` evenly spaced frame indices to measure at, always including
 * the first and last frame: at least two on a multi-frame sweep, so there are
 * always endpoints to interpolate between, and at most one per frame. Rounding
 * can collapse neighbours on short animations, so duplicates are dropped. */
function evenlySpacedIndices(total: number, count: number): number[] {
  if (total <= 1) {
    return [0];
  }
  const clamped = Math.min(total, Math.max(2, count));
  const indices: number[] = [];
  for (let i = 0; i < clamped; i++) {
    const index = Math.round((i * (total - 1)) / (clamped - 1));
    if (indices[indices.length - 1] !== index) {
      indices.push(index);
    }
  }
  return indices;
}

/** The palette range for `index`, log-interpolated between the surrounding
 * anchors (sorted ascending by frame index, at least one). Indices outside the
 * anchored span clamp to the nearest anchor. Interpolating the log of the
 * window matches how iteration counts grow geometrically with depth; the
 * bounds are rounded back to whole iterations with max kept above min. */
function interpolatePaletteRange(
  anchors: { index: number; range: PaletteRange }[],
  index: number,
): PaletteRange {
  if (index <= anchors[0].index) {
    return { ...anchors[0].range };
  }
  const last = anchors[anchors.length - 1];
  if (index >= last.index) {
    return { ...last.range };
  }

  let upper = 1;
  while (anchors[upper].index < index) {
    upper++;
  }
  const lower = anchors[upper - 1];
  const higher = anchors[upper];
  const t = (index - lower.index) / (higher.index - lower.index);

  const min = Math.round(logLerp(lower.range.min, higher.range.min, t));
  const max = Math.round(logLerp(lower.range.max, higher.range.max, t));
  return { min, max: Math.max(max, min + 1) };
}

/** Interpolates between two positive-ish iteration counts in log space. Values
 * are floored at 1 before the log so a zero floor stays finite. */
function logLerp(a: number, b: number, t: number): number {
  const logA = Math.log(Math.max(a, 1));
  const logB = Math.log(Math.max(b, 1));
  return Math.exp(logA + (logB - logA) * t);
}

export default ZoomAnimator;
