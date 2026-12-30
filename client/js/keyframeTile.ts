// Turns a rendered keyframe tile into its pieces of the video's frames: colors
// the samples with each frame's own coloring, then averages them down to
// output pixels. Runs in the render worker, right after the tile is rendered,
// so the samples never leave it.
//
// Averaging colors, rather than escape values, is what removes the sparkle:
// the average of two distant escape values is a color neither sample has.

import { keyframeWeight } from "./keyframes";
import type { FramePiece, KeyframeTile } from "./keyframes";
import type { ColoringOptions, FrameColoring } from "./protocol";
import { steadyFrameColoring } from "./steadyColors";

type Recolor = (values: Float32Array, coloring: ColoringOptions) => Uint8Array;

// Colors are looked up in a table per tile and frame, which is far cheaper
// than coloring every sample for every frame. The entries needed grow with
// how often the palette repeats.
const TABLE_SIZE = 4096;
const MAX_TABLE_SIZE = 32768;

// sRGB bytes to linear light, where averaging matches how the eye would blend
// the samples, and back.
const TO_LINEAR = Float32Array.from({ length: 256 }, (_, byte) => {
  const encoded = byte / 255;
  return encoded <= 0.04045
    ? encoded / 12.92
    : ((encoded + 0.055) / 1.055) ** 2.4;
});
const FROM_LINEAR_STEPS = 16384;
const FROM_LINEAR = Float32Array.from(
  { length: FROM_LINEAR_STEPS + 1 },
  (_, step) => {
    const linear = step / FROM_LINEAR_STEPS;
    return (
      255 *
      (linear <= 0.0031308
        ? linear * 12.92
        : 1.055 * linear ** (1 / 2.4) - 0.055)
    );
  },
);

/** A tile's samples as entries in a color table. The last entry is for
 * samples inside the set. */
type IndexedSamples = {
  indices: Uint16Array;
  // The value each entry stands for.
  entryValues: Float32Array;
};

/** Sorts samples into table entries. Escape values get entries that widen
 * with the distance from the tile's lowest one: a few samples near the set
 * can be far above the rest, and must not cost those their precision. Values
 * already in 0..1 (`isNormalized`) are spaced evenly. */
function indexSamples(
  values: Float32Array,
  isNormalized: boolean,
  size: number,
): IndexedSamples {
  let lowest = Infinity;
  let highest = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (Number.isFinite(value)) {
      lowest = Math.min(lowest, value);
      highest = Math.max(highest, value);
    }
  }

  const last = size - 1;
  const span = highest > lowest ? highest - lowest : 0;
  const logSpan = Math.log1p(span);
  const entryValues = new Float32Array(size + 1);
  for (let entry = 0; entry < size; entry++) {
    const along = entry / last;
    entryValues[entry] = Number.isFinite(lowest)
      ? lowest + (isNormalized ? along * span : Math.expm1(along * logSpan))
      : 0;
  }
  entryValues[size] = Infinity;

  const linearScale = span > 0 ? last / span : 0;
  const logScale = span > 0 ? last / logSpan : 0;
  const indices = new Uint16Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (!Number.isFinite(value)) {
      indices[i] = size;
    } else if (isNormalized) {
      indices[i] = Math.round((value - lowest) * linearScale);
    } else {
      indices[i] = Math.round(Math.log1p(value - lowest) * logScale);
    }
  }
  return { indices, entryValues };
}

/** The linear-light color of every table entry in a frame. */
function colorTable(
  entryValues: Float32Array,
  frame: FrameColoring,
  scale: number,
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
    // keyframe's zoom. Remeasure it at the frame's, so the boundary keeps its
    // weight on screen.
    values = entryValues.map((value) =>
      Number.isFinite(value)
        ? Math.tanh(Math.atanh(Math.min(1, value)) * scale)
        : value,
    );
  }

  const bytes = recolor(values, coloring);
  const table = new Float32Array(values.length * 3);
  for (let entry = 0; entry < values.length; entry++) {
    for (let channel = 0; channel < 3; channel++) {
      table[entry * 3 + channel] = TO_LINEAR[bytes[entry * 4 + channel]];
    }
  }
  return table;
}

/** Which samples each output pixel averages along one axis: every sample the
 * pixel overlaps, weighted by how much. */
type AxisFilter = {
  starts: Int32Array;
  // `taps` weights per pixel, padded with zeros.
  weights: Float32Array;
  taps: number;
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
  const starts = new Int32Array(pixelCount);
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
  return { starts, weights, taps };
}

/** Averages the samples under one piece, writing RGB bytes to `output`. The
 * bytes are scaled by the keyframe's weight, so the pieces covering a pixel
 * add up to its color. */
function averagePiece(
  piece: FramePiece,
  tile: KeyframeTile,
  indices: Uint16Array,
  table: Float32Array,
  frameWidth: number,
  frameHeight: number,
  output: Uint8ClampedArray,
) {
  const { x, y, width, height, role, scale } = piece;
  const samplesPerPixel = tile.density / scale;
  const across = axisFilter(
    x,
    width,
    frameWidth,
    samplesPerPixel,
    tile.left,
    tile.columns,
  );
  const down = axisFilter(
    y,
    height,
    frameHeight,
    samplesPerPixel,
    tile.top,
    tile.rows,
  );

  // Each sample row is averaged across once, then shared by the (at most two)
  // output rows it overlaps.
  const rowSums = Array.from(
    { length: down.taps },
    () => new Float32Array(width * 3),
  );
  const rowInSlot = new Int32Array(down.taps).fill(-1);
  const averageRow = (row: number): Float32Array => {
    const slot = row % down.taps;
    const sums = rowSums[slot];
    if (rowInSlot[slot] === row) {
      return sums;
    }
    rowInSlot[slot] = row;
    const rowStart = row * tile.columns;
    const { starts, weights, taps } = across;
    for (let i = 0; i < width; i++) {
      const start = rowStart + starts[i];
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let tap = 0; tap < taps; tap++) {
        const weight = weights[i * taps + tap];
        const entry = indices[start + tap] * 3;
        red += weight * table[entry];
        green += weight * table[entry + 1];
        blue += weight * table[entry + 2];
      }
      sums[i * 3] = red;
      sums[i * 3 + 1] = green;
      sums[i * 3 + 2] = blue;
    }
    return sums;
  };

  const pixels = new Float32Array(width * 3);
  for (let j = 0; j < height; j++) {
    pixels.fill(0);
    for (let tap = 0; tap < down.taps; tap++) {
      const weight = down.weights[j * down.taps + tap];
      if (weight === 0) {
        continue;
      }
      const sums = averageRow(down.starts[j] + tap);
      for (let i = 0; i < pixels.length; i++) {
        pixels[i] += weight * sums[i];
      }
    }

    const distanceY = Math.abs(y + j + 0.5 - frameHeight / 2) / frameHeight;
    for (let i = 0; i < width; i++) {
      const distanceX = Math.abs(x + i + 0.5 - frameWidth / 2) / frameWidth;
      const weight = keyframeWeight(
        role,
        scale,
        2 * Math.max(distanceX, distanceY),
      );
      for (let channel = 0; channel < 3; channel++) {
        const linear = Math.min(1, pixels[i * 3 + channel]);
        output[(j * width + i) * 3 + channel] =
          weight * FROM_LINEAR[Math.round(linear * FROM_LINEAR_STEPS)];
      }
    }
  }
}

/** The RGB bytes of every piece of a tile, in order. `colorings` holds each
 * piece's coloring. */
export function composeKeyframeTile(
  values: Float32Array,
  tile: KeyframeTile,
  colorings: FrameColoring[],
  frameWidth: number,
  frameHeight: number,
  recolor: Recolor,
): Uint8ClampedArray[] {
  const { coloring } = colorings[0];
  const isNormalized = coloring.distanceEstimate || coloring.atomDomain;
  const size = Math.min(
    MAX_TABLE_SIZE,
    TABLE_SIZE * Math.max(1, coloring.colorDensity),
  );
  const { indices, entryValues } = indexSamples(values, isNormalized, size);

  // Frames that share a coloring share its table, unless the colors depend on
  // the frame's scale too (see colorTable).
  const tables = new Map<FrameColoring, Float32Array>();
  const tableFor = (frame: FrameColoring, scale: number) => {
    let table = tables.get(frame);
    if (!table || coloring.distanceEstimate) {
      table = colorTable(entryValues, frame, scale, recolor);
      tables.set(frame, table);
    }
    return table;
  };

  return tile.pieces.map((piece, index) => {
    const output = new Uint8ClampedArray(piece.width * piece.height * 3);
    averagePiece(
      piece,
      tile,
      indices,
      tableFor(colorings[index], piece.scale),
      frameWidth,
      frameHeight,
      output,
    );
    return output;
  });
}
