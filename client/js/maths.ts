// The Rust module on the page's own thread. All maths lives in Rust (see
// CONTRIBUTING.md); what the page needs at once, without waiting its turn
// behind the tiles in the worker pool, is called here. Anything that takes
// longer than a few milliseconds belongs in a worker.

import { loadWasm } from "./loadWasm";
import type { PointLocation } from "./protocol";
import type { ViewHistogram } from "./TileCache";

/** The functions the page calls, documented in mandelbrot/src. Written out
 * because the generated types exist only after a build. */
export type RustMaths = {
  // coordinates.rs
  coordinates_at_tile(
    originRe: string,
    originIm: string,
    x: number,
    y: number,
    zoom: number,
    zoomOffset: number,
  ): string[];
  float_coordinates_at_tile(
    originRe: string,
    originIm: string,
    x: number,
    y: number,
    zoom: number,
    zoomOffset: number,
  ): Float64Array;
  tile_at_coordinates(
    originRe: string,
    originIm: string,
    re: string,
    im: string,
    zoom: number,
    zoomOffset: number,
  ): Float64Array;
  tile_at_offset(re: number, im: number, zoom: number): Float64Array;
  offset_between_tiles(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    zoom: number,
  ): Float64Array;
  round_coordinate(
    value: string,
    effectiveZoom: number,
    extraBits: number,
  ): string;
  display_decimal_places(effectiveZoom: number): number;
  tile_pixel_spacing(
    tileWidth: number,
    tileHeight: number,
    zoom: number,
    zoomOffset: number,
    imageWidth: number,
    imageHeight: number,
  ): number;
  is_direct_pixel_spacing(pixelSpacing: number): boolean;

  // orbit.rs
  orbit_at_point(
    options: PointLocation & {
      power: number;
      maxSteps: number;
      tolerance: number;
    },
  ): { points(): Float64Array; end: number; free(): void };

  // palette_fit.rs
  view_histogram(
    view: Float64Array,
    tiles: Float64Array,
    values: Float32Array[],
  ): ViewHistogram | null;
  palette_cdf(
    buckets: Float64Array,
    min: number,
    max: number,
    windowMin: number,
    windowMax: number,
    strength: number,
  ): Float32Array | undefined;
  animation_palette_ranges(anchors: Float64Array, frames: number): Float64Array;
  relative_palette_ranges(
    ranges: Float64Array,
    targetFrame: number,
    windowMin: number,
    windowMax: number,
  ): Float64Array;

  // steady_colors.rs
  steady_mapping(
    windowMin: number,
    windowMax: number,
    paletteCdf: Float32Array,
    strength: number,
    frames: Float32Array[],
  ): Float64Array;
};

let loaded: RustMaths | null = null;

/** Loads the module. The map waits for this before it shows anything. */
export async function loadMaths(): Promise<void> {
  loaded = await loadWasm();
}

/** The Rust functions. Only usable once `loadMaths` has finished. */
export function maths(): RustMaths {
  if (!loaded) {
    throw new Error("The Rust module has not loaded yet");
  }
  return loaded;
}
