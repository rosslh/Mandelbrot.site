// Turns a rendered layer tile into its pieces of the video's frames: colors
// the samples with each frame's own coloring, then averages them down to
// output pixels. Runs in the render worker, right after the tile is rendered,
// so the samples never leave it.
//
// Averaging colors, rather than escape values, is what removes the sparkle:
// the average of two distant escape values is a color neither sample has.

import type { FramePiece, LayerTile } from "./frameLayers";
import type { ColoringOptions, FrameColoring } from "./protocol";
import { steadyFrameColoring } from "./steadyColors";

type Recolor = (values: Float32Array, coloring: ColoringOptions) => Uint8Array;

/** A tile's samples as entries in a color table; the last entry is for samples
 * inside the set. Lives on the wasm side (mandelbrot/src/sample_average.rs),
 * where going through every sample is much faster than here. */
type IndexedSamples = {
  /** The value each entry stands for. */
  entry_values(): Float32Array;
  /** The average color of each output pixel as RGBA bytes, given each axis's
   * filter. */
  average(
    table: Float32Array,
    acrossStarts: Uint32Array,
    acrossWeights: Float32Array,
    downStarts: Uint32Array,
    downWeights: Float32Array,
  ): Uint8Array;
  free(): void;
};

/** Sorts samples into `size` entries, spaced evenly when the values are already
 * in 0..1 (`isNormalized`). */
type IndexSamples = (
  values: Float32Array,
  columns: number,
  isNormalized: boolean,
  size: number,
) => IndexedSamples;

// Colors are looked up in a table per tile and frame, which is far cheaper
// than coloring every sample for every frame. The entries needed grow with
// how often the palette repeats.
const TABLE_SIZE = 4096;
const MAX_TABLE_SIZE = 32768;

// sRGB bytes to linear light, where averaging matches how the eye would blend
// the samples.
const TO_LINEAR = Float32Array.from({ length: 256 }, (_, byte) => {
  const encoded = byte / 255;
  return encoded <= 0.04045
    ? encoded / 12.92
    : ((encoded + 0.055) / 1.055) ** 2.4;
});
/** The linear-light color of every table entry in a frame, as four floats: the
 * averager reads colors four channels at a time. */
function colorTable(
  entryValues: Float32Array,
  frame: FrameColoring,
  distanceScale: number,
  recolor: Recolor,
): Float32Array {
  let values = entryValues;
  let { coloring } = frame;
  if (frame.steady) {
    ({ values, coloring } = steadyFrameColoring(
      frame.steady.mapping,
      entryValues,
      { min: coloring.paletteMinIter, max: coloring.paletteMaxIter },
      frame.steady.strength,
      coloring,
    ));
  } else if (coloring.distanceEstimate) {
    // The brightness is tanh(distance in displayed pixels), measured at the
    // zoom of the widest frame. Remeasure it at this frame's, so the boundary
    // keeps its weight on screen.
    values = entryValues.map((value) =>
      Number.isFinite(value)
        ? Math.tanh(Math.atanh(Math.min(1, value)) * distanceScale)
        : value,
    );
  }

  const bytes = recolor(values, coloring);
  const table = new Float32Array(values.length * 4);
  for (let entry = 0; entry < values.length; entry++) {
    for (let channel = 0; channel < 3; channel++) {
      table[entry * 4 + channel] = TO_LINEAR[bytes[entry * 4 + channel]];
    }
  }
  return table;
}

/** Which samples each output pixel averages along one axis: every sample the
 * pixel overlaps, weighted by how much. */
type AxisFilter = {
  starts: Uint32Array;
  // The same number of weights for every pixel, padded with zeros.
  weights: Float32Array;
};

function axisFilter(
  firstPixel: number,
  pixelCount: number,
  size: number,
  samplesPerPixel: number,
  firstSample: number,
  sampleCount: number,
): AxisFilter {
  const taps = Math.ceil(samplesPerPixel) + 1;
  const starts = new Uint32Array(pixelCount);
  const weights = new Float32Array(pixelCount * taps);
  for (let i = 0; i < pixelCount; i++) {
    const from = (firstPixel + i - size / 2) * samplesPerPixel - firstSample;
    const to = from + samplesPerPixel;
    // Kept inside the tile when the last tap has no weight.
    const start = Math.min(Math.floor(from), sampleCount - taps);
    starts[i] = start;
    for (let tap = 0; tap < taps; tap++) {
      const overlap =
        Math.min(to, start + tap + 1) - Math.max(from, start + tap);
      weights[i * taps + tap] = Math.max(0, overlap) / samplesPerPixel;
    }
  }
  return { starts, weights };
}

/** Averages the samples under one piece into RGBA bytes. */
function averagePiece(
  piece: FramePiece,
  tile: LayerTile,
  samples: IndexedSamples,
  table: Float32Array,
  frameWidth: number,
  frameHeight: number,
): Uint8Array {
  const { x, y, width, height, density } = piece;
  const across = axisFilter(
    x,
    width,
    frameWidth,
    density,
    tile.left,
    tile.columns,
  );
  const down = axisFilter(y, height, frameHeight, density, tile.top, tile.rows);
  return samples.average(
    table,
    across.starts,
    across.weights,
    down.starts,
    down.weights,
  );
}

/** How finely the widest frame that uses a tile samples it, per axis. Distance
 * estimates are measured at that frame's zoom: they saturate, so they can be
 * remeasured for a deeper frame but not for a wider one. */
export function widestDensity(tile: LayerTile): number {
  return Math.max(...tile.pieces.map(({ density }) => density));
}

/** The RGBA bytes of every piece of a tile, in order. `colorings` holds each
 * piece's coloring. */
export function composeLayerTile(
  values: Float32Array,
  tile: LayerTile,
  colorings: FrameColoring[],
  frameWidth: number,
  frameHeight: number,
  recolor: Recolor,
  indexSamples: IndexSamples,
): Uint8Array[] {
  const { coloring } = colorings[0];
  const isNormalized = coloring.distanceEstimate || coloring.atomDomain;
  const size = Math.min(
    MAX_TABLE_SIZE,
    TABLE_SIZE * Math.max(1, coloring.colorDensity),
  );
  const samples = indexSamples(values, tile.columns, isNormalized, size);
  try {
    const entryValues = samples.entry_values();
    const widest = widestDensity(tile);
    // Frames that share a coloring share its table, unless the colors depend on
    // the frame's zoom too (see colorTable).
    const tables = new Map<FrameColoring, Float32Array>();
    const tableFor = (frame: FrameColoring, density: number) => {
      let table = tables.get(frame);
      if (!table || coloring.distanceEstimate) {
        table = colorTable(entryValues, frame, widest / density, recolor);
        tables.set(frame, table);
      }
      return table;
    };

    return tile.pieces.map((piece, index) =>
      averagePiece(
        piece,
        tile,
        samples,
        tableFor(colorings[index], piece.density),
        frameWidth,
        frameHeight,
      ),
    );
  } finally {
    // Not garbage collected.
    samples.free();
  }
}
