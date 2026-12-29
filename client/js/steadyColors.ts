// Steady colors for zoom animations (issue #57): one mapping from escape
// value to palette position shared by every frame, so a point keeps its color
// while the camera moves. Deliberately free of DOM and map coupling, like
// animationFrames.ts, so the math can be exercised on its own.
//
// The on-screen mapping only describes the target view's iteration counts;
// everything a shallower frame shows sits below its window and would clamp to
// one color. So the mapping is extended downward: below the window the
// palette keeps running backwards, at a rate measured from the frames
// themselves.

import type { ColoringOptions } from "./protocol";

type IterationWindow = { min: number; max: number };

// Histogram bins grow geometrically with the escape value, because iteration
// counts grow geometrically with depth: fine enough for the few iterations a
// full-set view spans, without needing millions of bins for a deep one. The
// shift keeps the first bins finite and covers smoothed values that dip
// slightly below zero.
const BIN_GROWTH = 1.005;
const BIN_SHIFT = 8;
const LOWEST_VALUE = -5;
// A frame that is nearly all interior has very few escaped pixels, which
// would each count as a large share of it and stretch the palette around
// them. Frames are normalized as if at least this fraction had escaped.
const MIN_ESCAPED_FRACTION = 0.05;
// On-screen mass below which the bottom of the window counts as empty. A
// manual window can start far below anything in view, and the on-screen table
// is flat there, so the extension takes over from where the mass begins.
const EMPTY_MASS = 0.001;

/** The shared mapping: palette position by escape value, where the on-screen
 * window spans 0..1 and the extension runs below 0. */
export type SteadyMapping = {
  window: IterationWindow;
  // The fully equalized on-screen table over the window, sampled uniformly.
  table: Float64Array;
  // Where the extension takes over, going down.
  start: number;
  // Positions at the bin edges below `start`, nearest first.
  extension: Float64Array;
};

/** The on-screen table with the slider's blend toward linear undone, so the
 * equalized part can be shared across frames while the linear part follows
 * each frame's own window. A missing table is the linear mapping. */
function fullyEqualized(
  paletteCdf: Float32Array | null,
  strength: number,
): Float64Array {
  if (paletteCdf === null || paletteCdf.length < 2 || strength <= 0) {
    return Float64Array.of(0, 1);
  }
  const last = paletteCdf.length - 1;
  const table = new Float64Array(paletteCdf.length);
  for (let k = 1; k <= last; k++) {
    const equalized = (paletteCdf[k] - (1 - strength) * (k / last)) / strength;
    // Undoing the blend magnifies rounding; keep the table nondecreasing.
    table[k] = Math.min(1, Math.max(table[k - 1], equalized));
  }
  table[last] = 1;
  return table;
}

/** Builds the shared mapping from the on-screen window and equalization table
 * (blended at `strength`, 0..1) and the escape values of frames sampled across
 * the zoom. Going down one bin, the position drops by Σh² / Σh, where h is
 * the bin's share of each frame's escaped pixels: the average share, weighted
 * toward the frames where that bin is most visible. That brings every depth close
 * to the palette spread equalizing it alone would give. */
export function buildSteadyMapping(
  window: IterationWindow,
  paletteCdf: Float32Array | null,
  strength: number,
  sampledFrames: Float32Array[],
): SteadyMapping {
  const table = fullyEqualized(paletteCdf, strength);
  const last = table.length - 1;
  let startIndex = 0;
  while (startIndex < last && table[startIndex + 1] <= EMPTY_MASS) {
    startIndex++;
  }
  const start = window.min + (startIndex / last) * (window.max - window.min);

  const logStart = Math.log(start + BIN_SHIFT);
  const binCount =
    start > LOWEST_VALUE
      ? Math.ceil(
          (logStart - Math.log(LOWEST_VALUE + BIN_SHIFT)) /
            Math.log(BIN_GROWTH),
        )
      : 0;

  const sums = new Float64Array(binCount);
  const squares = new Float64Array(binCount);
  const counts = new Uint32Array(binCount);
  for (const values of sampledFrames) {
    counts.fill(0);
    let escaped = 0;
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (!Number.isFinite(value)) {
        continue;
      }
      escaped++;
      if (value < start && binCount > 0) {
        counts[
          Math.min(binCount - 1, Math.floor(binsBelow(value, logStart)))
        ]++;
      }
    }
    if (escaped === 0) {
      continue;
    }
    const total = Math.max(escaped, values.length * MIN_ESCAPED_FRACTION);
    for (let bin = 0; bin < binCount; bin++) {
      const share = counts[bin] / total;
      sums[bin] += share;
      squares[bin] += share * share;
    }
  }

  const extension = new Float64Array(binCount + 1);
  extension[0] = table[startIndex];
  for (let bin = 0; bin < binCount; bin++) {
    const rate = sums[bin] > 0 ? squares[bin] / sums[bin] : 0;
    extension[bin + 1] = extension[bin] - rate;
  }

  return { window, table, start, extension };
}

/** A window's width, kept above zero so a collapsed manual window still
 * maps: everything above it takes the palette's top end, as on screen. */
function windowSpan(window: IterationWindow): number {
  return Math.max(window.max - window.min, Number.EPSILON);
}

/** How many bins below the start of the extension a value lies. */
function binsBelow(value: number, logStart: number): number {
  const shifted = Math.max(value, LOWEST_VALUE) + BIN_SHIFT;
  return (logStart - Math.log(shifted)) / Math.log(BIN_GROWTH);
}

/** Linear interpolation into `table` at a fractional index, clamped to it. */
function lookup(table: Float64Array, index: number): number {
  const last = table.length - 1;
  if (index <= 0) {
    return table[0];
  }
  if (index >= last) {
    return table[last];
  }
  const lower = Math.floor(index);
  return table[lower] + (table[lower + 1] - table[lower]) * (index - lower);
}

/** Colors one frame through the shared mapping: returns stand-in values and
 * the coloring options that recolor them. `coloring` must carry no
 * equalization table; the shared mapping replaces it. `frameWindow` is the frame's own
 * linear window, which the slider's strength blends the shared mapping with
 * (at 1 it has no effect); on the target frame, whose window is the on-screen
 * one, the blend is exactly the on-screen mapping.
 *
 * The recolor path maps 0..1 across a window and then repeats the palette, so
 * it cannot run below the window's start. Instead the whole pattern — density
 * and offset included — is resolved here into a distance along the repeating
 * palette, shifted up by a whole number of its two-palette-length periods to
 * stay positive, and handed over as values that map one-to-one. */
export function steadyFrameColoring(
  mapping: SteadyMapping,
  values: Float32Array,
  frameWindow: IterationWindow,
  strength: number,
  coloring: ColoringOptions,
): { values: Float32Array; coloring: ColoringOptions } {
  const density = Math.max(1, coloring.colorDensity);
  // A single pass rotates with a seam where the palette's ends meet instead
  // of folding back, and a full turn is no shift at all (see
  // apply_color_cycles in mandelbrot/src/lib.rs).
  // Skipping one palette length past the seam reproduces that jump in the
  // folding pattern, and is a no-op for cyclical palettes, which wrap.
  const offset =
    density === 1 ? coloring.paletteOffset % 1 : coloring.paletteOffset;
  const rotates = density === 1 && offset > 0;

  const lowest = strength * mapping.extension[mapping.extension.length - 1];
  const shift = 2 * Math.ceil(Math.max(0, -(lowest * density)) / 2);
  const length = shift + density + 2;

  const frameSpan = windowSpan(frameWindow);
  const logStart = Math.log(mapping.start + BIN_SHIFT);
  const { window, table, start, extension } = mapping;
  const tableScale = (table.length - 1) / windowSpan(window);

  const result = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (!Number.isFinite(value)) {
      result[i] = value;
      continue;
    }
    const shared =
      value < start
        ? lookup(extension, binsBelow(value, logStart))
        : lookup(table, (value - window.min) * tableScale);
    const linear = Math.min(
      1,
      Math.max(0, (value - frameWindow.min) / frameSpan),
    );
    const position = (1 - strength) * linear + strength * shared;
    let along = position * density + offset;
    if (rotates && along >= 1) {
      along += 1;
    }
    result[i] = along + shift;
  }

  return {
    values: result,
    coloring: {
      ...coloring,
      paletteMinIter: 0,
      paletteMaxIter: length,
      colorDensity: length,
      paletteOffset: 0,
    },
  };
}
