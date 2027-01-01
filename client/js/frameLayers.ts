// Layers for zoom animations: which parts of the plane to render, how finely,
// and which part of every video frame each one fills in. Pure geometry, free
// of any DOM or map coupling, like animationFrames.ts.
//
// A video frame sampled once per pixel sparkles, because near the boundary
// neighboring samples have unrelated values and every frame samples different
// points. So frames are averaged down from more samples than they have
// pixels. Rendering that many for every frame would be slow, and consecutive
// frames show nearly the same thing, so frames share samples.
//
// The plane is cut into nested frame-shaped rings around the point being
// zoomed into. The wider a ring, the more coarsely it is sampled: just finely
// enough for the deepest frame that still shows it, at that frame's edge. A
// ring keeps getting smaller and sharper in the frames that show more. Rather
// than fill the middle of a wide frame from ever more tiny rings, a "center"
// layer, rendered once per doubling, covers it.
//
// Every pixel belongs to exactly one layer. No blending is needed where they
// meet: both sides average enough samples to agree on the color.

import type { TileRect } from "./protocol";

// Samples per output pixel, per axis, where a frame is sampled most coarsely:
// at its edges, just before a ring leaves it. Toward the middle there are more.
// Compression adds more flicker to the finished video than sampling more finely
// would remove (bench/LOG.md 2026-12-31).
const MIN_SAMPLES = 2;

// More rings match the sampling to what frames need more closely, but make
// smaller tiles, which cost more per sample.
const RINGS_PER_DOUBLING = 3;

// The most of a frame's half-size a center layer covers. Smaller centers take
// fewer samples but keep rings in use for longer, which means averaging them
// for more frames and holding more unfinished frames in memory.
const MAX_CENTER = 0.5;

// How many doublings deeper than needed the deepest view is sampled. It is the
// one picture a zoom in stops on, where leftover noise is easiest to see.
const EXTRA_LEVELS_AT_TARGET = 1;

/** A distance from the zoom's center, as a fraction of 2^`level` times the
 * deepest frame's half-size. Layers that share an edge must write it with the
 * same level, so that no pixel is lost or doubled to rounding. */
type Edge = { level: number; fraction: number };

/** Part of the plane, sampled evenly: everything between two nested
 * rectangles, or inside `outer` when there is no `inner`. Levels count
 * doublings outward from the deepest frame. */
type Layer = {
  // The level of a frame for which the layer has exactly MIN_SAMPLES per
  // output pixel. No deeper frame uses it.
  level: number;
  inner: number | null;
  outer: number;
  frames: number[];
};

/** The part of one frame a tile fills in: a rectangle of output pixels. */
export type FramePiece = {
  frame: number;
  // Samples per output pixel, per axis.
  density: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

/** A rectangle of a layer's samples. Positions count samples from the zoom's
 * center. */
export type LayerTile = {
  // The effective zoom at which the samples are MIN_SAMPLES per output pixel.
  zoom: number;
  left: number;
  top: number;
  columns: number;
  rows: number;
  pieces: FramePiece[];
};

/** The tiles to render for frames at the given zooms, in the order the video
 * first needs them. */
export function planLayerTiles(
  frameZooms: number[],
  width: number,
  height: number,
): LayerTile[] {
  const deepest = Math.max(...frameZooms);
  const levels = frameZooms.map((zoom) => deepest - zoom);
  const tilesOf = (layers: Layer[]) =>
    layers
      .flatMap((layer) => cutLayer(layer, levels, deepest, width, height))
      .sort((a, b) => firstFrame(a) - firstFrame(b));

  const shared = tilesOf(sharedLayers(levels));
  // A short, deep zoom has so few frames per doubling that sharing samples
  // costs more than it saves.
  const separateSamples = levels.length * width * height * MIN_SAMPLES ** 2;
  return countSamples(shared) < separateSamples
    ? shared
    : tilesOf(
        levels.map(
          (level, frame): Layer => ({
            level,
            inner: null,
            outer: level,
            frames: [frame],
          }),
        ),
      );
}

export function countSamples(tiles: LayerTile[]): number {
  return tiles.reduce((sum, { columns, rows }) => sum + columns * rows, 0);
}

function firstFrame(tile: LayerTile): number {
  return Math.min(...tile.pieces.map(({ frame }) => frame));
}

/** The centers and rings that frames at the given levels are made from. */
function sharedLayers(levels: number[]): Layer[] {
  const centers = new Map<number, Layer>();
  const rings = new Map<number, Layer>();
  const use = (
    layers: Map<number, Layer>,
    key: number,
    frame: number,
    layer: Omit<Layer, "frames">,
  ) => {
    const existing = layers.get(key);
    if (existing) {
      existing.frames.push(frame);
    } else {
      layers.set(key, { ...layer, frames: [frame] });
    }
  };

  levels.forEach((level, frame) => {
    // The deepest center fills the whole deepest frame.
    const center = Math.max(0, Math.floor(level + Math.log2(MAX_CENTER)));
    use(centers, center, frame, {
      level:
        center === 0 ? -EXTRA_LEVELS_AT_TARGET : center - Math.log2(MAX_CENTER),
      inner: null,
      outer: center,
    });
    for (
      let ring = center * RINGS_PER_DOUBLING;
      ring / RINGS_PER_DOUBLING < level;
      ring++
    ) {
      const inner = ring / RINGS_PER_DOUBLING;
      const outer = (ring + 1) / RINGS_PER_DOUBLING;
      use(rings, ring, frame, { level: inner, inner, outer });
    }
  });
  return [...centers.values(), ...rings.values()];
}

/** The output pixels along one axis whose centers fall between two edges, in
 * a frame at `level`. */
function pixelSpan(
  from: Edge,
  to: Edge,
  level: number,
  size: number,
): [number, number] {
  const firstPixelFrom = (edge: Edge) => {
    const position = edge.fraction * 2 ** (edge.level - level);
    return Math.min(
      size,
      Math.max(0, Math.ceil(((position + 1) * size) / 2 - 0.5)),
    );
  };
  return [firstPixelFrom(from), firstPixelFrom(to)];
}

/** The samples along one axis that some runs of output pixels average, as the
 * first one and how many. One spare sample at the end leaves room for a pixel
 * that starts partway through a sample. */
function sampleSpan(
  runs: { start: number; length: number; density: number }[],
  size: number,
): [number, number] {
  let first = Infinity;
  let end = -Infinity;
  for (const { start, length, density } of runs) {
    first = Math.min(first, Math.floor((start - size / 2) * density));
    end = Math.max(end, Math.ceil((start + length - size / 2) * density));
  }
  return [first, end + 1 - first];
}

/** Cuts a layer into tiles, leaving out those no frame needs. */
function cutLayer(
  layer: Layer,
  levels: number[],
  deepest: number,
  width: number,
  height: number,
): LayerTile[] {
  const { inner, outer } = layer;
  const cuts: Edge[] =
    inner === null
      ? [-1, -0.5, 0, 0.5, 1].map((fraction) => ({ level: outer, fraction }))
      : [
          { level: outer, fraction: -1 },
          ...[-1, -0.5, 0, 0.5, 1].map((fraction) => ({
            level: inner,
            fraction,
          })),
          { level: outer, fraction: 1 },
        ];
  const last = cuts.length - 2;
  const isInnermost = (index: number) => index > 0 && index < last;

  const tiles: LayerTile[] = [];
  for (let row = 0; row <= last; row++) {
    for (let column = 0; column <= last; column++) {
      if (inner !== null && isInnermost(row) && isInnermost(column)) {
        continue;
      }
      const pieces: FramePiece[] = [];
      for (const frame of layer.frames) {
        const level = levels[frame];
        const [x0, x1] = pixelSpan(
          cuts[column],
          cuts[column + 1],
          level,
          width,
        );
        const [y0, y1] = pixelSpan(cuts[row], cuts[row + 1], level, height);
        if (x0 < x1 && y0 < y1) {
          pieces.push({
            frame,
            density: MIN_SAMPLES * 2 ** (level - layer.level),
            x: x0,
            y: y0,
            width: x1 - x0,
            height: y1 - y0,
          });
        }
      }
      if (pieces.length > 0) {
        const [left, columns] = sampleSpan(
          pieces.map(({ x, width: length, density }) => ({
            start: x,
            length,
            density,
          })),
          width,
        );
        const [top, rows] = sampleSpan(
          pieces.map(({ y, height: length, density }) => ({
            start: y,
            length,
            density,
          })),
          height,
        );
        const zoom = deepest - layer.level;
        tiles.push({ zoom, left, top, columns, rows, pieces });
      }
    }
  }
  return tiles;
}

/** The tile-space rectangle of a tile's samples. `view` is what a frame at the
 * tile's zoom shows. A render places its first and last samples exactly on the
 * bounds, so these run between the centers of the outermost samples. */
export function layerTileBounds(
  tile: LayerTile,
  view: TileRect,
  width: number,
  height: number,
): TileRect {
  const centerX = (view.xMin + view.xMax) / 2;
  const centerY = (view.yMin + view.yMax) / 2;
  const stepX = (view.xMax - view.xMin) / (width * MIN_SAMPLES);
  const stepY = (view.yMax - view.yMin) / (height * MIN_SAMPLES);
  return {
    xMin: centerX + (tile.left + 0.5) * stepX,
    xMax: centerX + (tile.left + tile.columns - 0.5) * stepX,
    yMin: centerY + (tile.top + 0.5) * stepY,
    yMax: centerY + (tile.top + tile.rows - 0.5) * stepY,
    zoom: view.zoom,
  };
}
