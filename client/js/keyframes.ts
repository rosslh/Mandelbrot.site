// Keyframes for zoom animations: which views to render, and which part of
// each one every video frame is made from. Pure geometry, free of any DOM or
// map coupling, like animationFrames.ts.
//
// A video frame sampled once per pixel sparkles, because near the boundary
// neighboring samples have unrelated values and every frame samples different
// points. So frames are averaged down from more samples than they have
// pixels. Rendering that many for every frame would be slow, and consecutive
// frames show nearly the same thing, so the samples are shared: one
// oversampled keyframe is rendered per doubling of the magnification, and a
// frame is made from the two keyframes around its depth.
//
// The deeper keyframe is the sharper one but only covers the middle of the
// frame, so the wider one fills in around it. The two cross-fade over a band
// just outside the deeper keyframe's nominal view. That band has left the
// frame by the time the wider keyframe is dropped, so handing over never
// changes the picture all at once.

import type { TileRect } from "./protocol";

/** How finely a video is sampled. */
export type AnimationQuality = "standard" | "high";

// Samples per output pixel, per axis, where a frame is sampled most coarsely:
// at its edges just before the next keyframe takes over. The middle gets up
// to four times as many per axis.
const MIN_SAMPLES: Record<AnimationQuality, number> = { standard: 2, high: 3 };

// Keyframes extend this far past their nominal view, as a fraction of its
// half-size. The cross-fade happens there.
const FADE = 0.125;

// Where keyframes are cut into tiles, as fractions of the nominal half-size.
// The cuts at a half matter: a deeper keyframe covers everything inside them,
// so those tiles are usually not needed.
const TILE_EDGES = [
  -1 - FADE,
  -0.8125,
  -0.5,
  -0.25,
  0,
  0.25,
  0.5,
  0.8125,
  1 + FADE,
];

// Guards the choice of keyframe against rounding in the frame zooms.
const ZOOM_EPSILON = 1e-9;

/** Which pixels of a frame a keyframe contributes to: "all" of them, those
 * "around" the next deeper keyframe, or the "middle" (it is that one). */
export type KeyframeRole = "all" | "around" | "middle";

type FrameUse = {
  frame: number;
  // Magnification of the frame relative to the keyframe.
  scale: number;
  role: KeyframeRole;
};

export type Keyframe = {
  zoom: number;
  // Samples per output pixel, per axis, at the keyframe's own zoom.
  density: number;
  uses: FrameUse[];
};

/** The part of one frame a tile fills in: a rectangle of output pixels. */
export type FramePiece = {
  frame: number;
  scale: number;
  role: KeyframeRole;
  x: number;
  y: number;
  width: number;
  height: number;
};

/** A rectangle of a keyframe's samples. Positions count samples from the
 * keyframe's center. */
export type KeyframeTile = {
  left: number;
  top: number;
  columns: number;
  rows: number;
  density: number;
  pieces: FramePiece[];
};

/** The keyframes to render for frames at the given zooms, shallowest first.
 * A short, deep zoom has so few frames per doubling that sharing samples
 * costs more than it saves; every frame is then its own keyframe. */
export function planKeyframes(
  frameZooms: number[],
  quality: AnimationQuality,
): Keyframe[] {
  const minSamples = MIN_SAMPLES[quality];
  // Doubled, because a keyframe is magnified up to twofold.
  const density = 2 * minSamples;
  const deepest = Math.max(...frameZooms);
  const levelsUp = (zoom: number) =>
    Math.max(0, Math.ceil(deepest - zoom - ZOOM_EPSILON));
  const count = levelsUp(Math.min(...frameZooms)) + 1;

  if (count * density ** 2 >= frameZooms.length * minSamples ** 2) {
    return frameZooms
      .map(
        (zoom, frame): Keyframe => ({
          zoom,
          density: minSamples,
          uses: [{ frame, scale: 1, role: "all" }],
        }),
      )
      .sort((a, b) => a.zoom - b.zoom);
  }

  const keyframes = Array.from(
    { length: count },
    (_, index): Keyframe => ({
      zoom: deepest - (count - 1 - index),
      density,
      uses: [],
    }),
  );
  frameZooms.forEach((zoom, frame) => {
    const index = count - 1 - levelsUp(zoom);
    const outer = keyframes[index];
    const scale = 2 ** (zoom - outer.zoom);
    if (index === count - 1) {
      outer.uses.push({ frame, scale, role: "all" });
      return;
    }
    outer.uses.push({ frame, scale, role: "around" });
    keyframes[index + 1].uses.push({
      frame,
      scale: scale / 2,
      role: "middle",
    });
  });
  return keyframes;
}

/** How much a keyframe contributes to an output pixel, 0..1. `distance` is how
 * far the pixel is from the frame's center, where 1 is the frame's edge. The
 * weights of the keyframes sharing a pixel add up to 1. */
export function keyframeWeight(
  role: KeyframeRole,
  scale: number,
  distance: number,
): number {
  if (role === "all") {
    return 1;
  }
  const middleScale = role === "middle" ? scale : scale / 2;
  const middle = Math.min(
    1,
    Math.max(0, (1 + FADE - distance / middleScale) / FADE),
  );
  return role === "middle" ? middle : 1 - middle;
}

/** The output pixels along one axis whose centers fall between two sample
 * positions. Adjacent spans share an edge, so each pixel gets one tile. */
function pixelSpan(
  from: number,
  to: number,
  samplesPerPixel: number,
  size: number,
): [number, number] {
  const firstPixelFrom = (position: number) =>
    Math.min(
      size,
      Math.max(0, Math.ceil(position / samplesPerPixel + size / 2 - 0.5)),
    );
  return [firstPixelFrom(from), firstPixelFrom(to)];
}

/** The nearest and farthest a span of pixels gets to the frame's center,
 * where 1 is the frame's edge. */
function spanDistances(
  start: number,
  end: number,
  size: number,
): [number, number] {
  const first = (start + 0.5 - size / 2) / (size / 2);
  const last = (end - 0.5 - size / 2) / (size / 2);
  return [Math.max(0, first, -last), Math.max(Math.abs(first), Math.abs(last))];
}

/** The samples along one axis that some runs of output pixels average, as the
 * first one and how many. One spare sample at the end leaves room for a pixel
 * that starts partway through a sample. */
function sampleSpan(
  runs: { start: number; length: number; scale: number }[],
  size: number,
  density: number,
): [number, number] {
  let first = Infinity;
  let end = -Infinity;
  for (const { start, length, scale } of runs) {
    const samplesPerPixel = density / scale;
    first = Math.min(first, Math.floor((start - size / 2) * samplesPerPixel));
    end = Math.max(
      end,
      Math.ceil((start + length - size / 2) * samplesPerPixel),
    );
  }
  return [first, end + 1 - first];
}

/** Cuts a keyframe into tiles, leaving out those no frame needs. */
export function keyframeTiles(
  keyframe: Keyframe,
  width: number,
  height: number,
): KeyframeTile[] {
  const { density } = keyframe;
  const cuts = (size: number) =>
    TILE_EDGES.map((edge) => {
      const cut = (edge * size * density) / 2;
      // The outer edges round outward, so they never clip the cross-fade.
      return Math.abs(edge) > 1
        ? Math.sign(cut) * Math.ceil(Math.abs(cut))
        : Math.round(cut);
    });
  const xCuts = cuts(width);
  const yCuts = cuts(height);

  const tiles: KeyframeTile[] = [];
  for (let row = 0; row + 1 < yCuts.length; row++) {
    for (let column = 0; column + 1 < xCuts.length; column++) {
      const pieces: FramePiece[] = [];
      for (const { frame, scale, role } of keyframe.uses) {
        const samplesPerPixel = density / scale;
        const [x0, x1] = pixelSpan(
          xCuts[column],
          xCuts[column + 1],
          samplesPerPixel,
          width,
        );
        const [y0, y1] = pixelSpan(
          yCuts[row],
          yCuts[row + 1],
          samplesPerPixel,
          height,
        );
        if (x0 >= x1 || y0 >= y1) {
          continue;
        }
        const [nearX, farX] = spanDistances(x0, x1, width);
        const [nearY, farY] = spanDistances(y0, y1, height);
        // The weight only rises or only falls with distance.
        if (
          keyframeWeight(role, scale, Math.max(nearX, nearY)) === 0 &&
          keyframeWeight(role, scale, Math.max(farX, farY)) === 0
        ) {
          continue;
        }
        pieces.push({
          frame,
          scale,
          role,
          x: x0,
          y: y0,
          width: x1 - x0,
          height: y1 - y0,
        });
      }
      if (pieces.length > 0) {
        const [left, columns] = sampleSpan(
          pieces.map((piece) => ({
            ...piece,
            start: piece.x,
            length: piece.width,
          })),
          width,
          density,
        );
        const [top, rows] = sampleSpan(
          pieces.map((piece) => ({
            ...piece,
            start: piece.y,
            length: piece.height,
          })),
          height,
          density,
        );
        tiles.push({ left, top, columns, rows, density, pieces });
      }
    }
  }
  return tiles;
}

/** The tile-space rectangle of a tile's samples. `view` is the keyframe's
 * nominal view. A render places its first and last samples exactly on the
 * bounds, so these run between the centers of the outermost samples. */
export function keyframeTileBounds(
  tile: KeyframeTile,
  view: TileRect,
  width: number,
  height: number,
): TileRect {
  const centerX = (view.xMin + view.xMax) / 2;
  const centerY = (view.yMin + view.yMax) / 2;
  const stepX = (view.xMax - view.xMin) / (width * tile.density);
  const stepY = (view.yMax - view.yMin) / (height * tile.density);
  return {
    xMin: centerX + (tile.left + 0.5) * stepX,
    xMax: centerX + (tile.left + tile.columns - 0.5) * stepX,
    yMin: centerY + (tile.top + 0.5) * stepY,
    yMax: centerY + (tile.top + tile.rows - 0.5) * stepY,
    zoom: view.zoom,
  };
}
