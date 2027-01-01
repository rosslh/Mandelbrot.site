import { maths } from "./maths";
import type { MandelbrotResponse, TileRect } from "./protocol";

// The x/y/z triple identifying a cached tile. Structurally satisfied by
// Leaflet's `Coords` (the tile layer's case) and by plain objects (offscreen
// consumers like the zoom animator's per-frame palette fit).
type TilePositionKey = { x: number; y: number; z: number };

export type TileIterationRange = { min: number; max: number };

/** The center-weighted escape-value distribution of the visible pixels, with
 * the palette range fitted to it. The Rust struct of the same name
 * (mandelbrot/src/palette_fit.rs) explains the fields. */
export type ViewHistogram = {
  min: number;
  max: number;
  buckets: number[];
  peak: number;
  escapedMass: number;
  interiorMass: number;
  median: number;
  fitted: TileIterationRange;
};

export type CachedTile = {
  // Leaflet tile coordinates: the tile spans [x, x+1) × [y, y+1) in tile
  // space at its zoom.
  x: number;
  y: number;
  zoom: number;
  // Escaped-pixel iteration range; null when the tile is entirely inside
  // the set.
  range: TileIterationRange | null;
  // The on-screen canvas the tile is drawn to, plus the per-pixel smoothed
  // escape values that produced it, so the tile can be recolored in place
  // without recomputing escape times.
  canvas: HTMLCanvasElement;
  values: Float32Array;
  width: number;
  height: number;
  // Precision tier that rendered the tile (see tierOverlay.ts), so the
  // diagnostics overlay can be redrawn on toggle without re-rendering.
  tier: number;
};

/** Caches each loaded tile's escape data as it renders: the iteration range
 * feeds palette auto-fitting, and the per-pixel values + canvas let a new
 * palette range be applied by recoloring instead of re-rendering.
 *
 * The fit only sees what the user sees: pixels outside the viewport carry no
 * weight, and the rest count for less the farther they are from its center. */
class TileCache {
  private tiles = new Map<string, CachedTile>();
  // Measuring the view reads every visible pixel, so the result is kept until
  // the cache contents or the viewport change.
  private version = 0;
  private lastStats: {
    version: number;
    bounds: TileRect;
    result: ViewHistogram | null;
  } | null = null;

  private key(position: TilePositionKey): string {
    return `${position.x}:${position.y}:${position.z}`;
  }

  record(
    position: TilePositionKey,
    minIter: number | null,
    maxIter: number | null,
    canvas: HTMLCanvasElement,
    values: Float32Array,
    tier: number,
  ) {
    this.tiles.set(this.key(position), {
      x: position.x,
      y: position.y,
      zoom: position.z,
      range:
        minIter !== null && maxIter !== null
          ? { min: minIter, max: maxIter }
          : null,
      canvas,
      values,
      width: canvas.width,
      height: canvas.height,
      tier,
    });
    this.version += 1;
  }

  remove(position: TilePositionKey) {
    if (this.tiles.delete(this.key(position))) {
      this.version += 1;
    }
  }

  clear() {
    this.tiles.clear();
    this.version += 1;
  }

  /** The distribution of the escape values in the given viewport (in tile
   * space), or null when no visible tile has reported a range. */
  viewStats(bounds: TileRect): ViewHistogram | null {
    const last = this.lastStats;
    if (
      last &&
      last.version === this.version &&
      last.bounds.zoom === bounds.zoom &&
      last.bounds.xMin === bounds.xMin &&
      last.bounds.xMax === bounds.xMax &&
      last.bounds.yMin === bounds.yMin &&
      last.bounds.yMax === bounds.yMax
    ) {
      return last.result;
    }

    const result = measureView(bounds, this.tilesAtZoom(bounds.zoom));
    this.lastStats = { version: this.version, bounds, result };
    return result;
  }

  /** All cached tiles at the given zoom. */
  tilesAtZoom(zoom: number): CachedTile[] {
    return [...this.tiles.values()].filter((tile) => tile.zoom === zoom);
  }
}

function measureView(
  bounds: TileRect,
  tiles: Omit<CachedTile, "canvas" | "zoom" | "tier">[],
): ViewHistogram | null {
  const geometry: number[] = [];
  const values: Float32Array[] = [];
  for (const tile of tiles) {
    if (tile.range) {
      const { x, y, width, height, range } = tile;
      geometry.push(x, y, width, height, range.min, range.max);
      values.push(tile.values);
    }
  }
  return maths().view_histogram(
    Float64Array.of(bounds.xMin, bounds.xMax, bounds.yMin, bounds.yMax),
    Float64Array.from(geometry),
    values,
  );
}

/** The histogram-coloring table for a palette window, blended toward the linear
 * mapping by `strength` (0..1). Null means the exact linear mapping (no table
 * sent): at strength 0, or when the window holds no visible escaped pixels. */
export function buildPaletteCdf(
  stats: ViewHistogram,
  window: TileIterationRange,
  strength = 1,
): Float32Array | null {
  return (
    maths().palette_cdf(
      Float64Array.from(stats.buckets),
      stats.min,
      stats.max,
      window.min,
      window.max,
      strength,
    ) ?? null
  );
}

/** Measures a single offscreen render as if it filled the viewport, for
 * consumers that fit the palette to their own picture: the Navigator panel's
 * Julia thumbnail and minimap, the zoom animator's frames, image exports. Null
 * when it has no escape values (all-interior, or values not requested). */
export function measureRender(
  response: MandelbrotResponse,
  width: number,
  height: number,
): ViewHistogram | null {
  const { values, minIter, maxIter } = response;
  if (!values || minIter === null || maxIter === null) {
    return null;
  }
  const range = { min: minIter, max: maxIter };
  return measureView({ xMin: 0, xMax: 1, yMin: 0, yMax: 1, zoom: 0 }, [
    { x: 0, y: 0, width, height, range, values },
  ]);
}

export default TileCache;
