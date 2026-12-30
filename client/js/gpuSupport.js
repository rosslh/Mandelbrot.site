// What the WebGPU renderer can draw, and on which devices. Shared by the main
// thread, which decides tile by tile whether to ask for the GPU (see
// MandelbrotMap.gpuRequest), and gpu.js, the lazy worker chunk that does the
// rendering. Kept free of imports so the bench page can load it as is.

// Tile-space scale shared with the wasm renderer (perturbation.rs
// TILE_SPACE_SCALE): 200 / 128.
const TILE_SPACE_SCALE = 200 / 128;

// The GPU takes over where the wasm switches from direct f64 to its slower
// perturbation renderer (perturbation.rs MIN_DIRECT_PIXEL_SPACING): zoom 46
// at 200px tiles. Shallower, the wasm is as fast or faster (bench/LOG.md
// 2026-12-10: grid-z45 was 11% slower on the GPU). The fine end is zoom 60
// plus half a step, the deepest views the accuracy gate has passed.
const MIN_DIRECT_PIXEL_SPACING = 2 ** -50;
const MIN_GPU_PIXEL_SPACING = 2 ** -65.5;

// Tiles above the layout size (supersampling, high-DPI) are unverified.
const MAX_TILE_SIZE = 200;
// The gate has not run on larger budgets, and each pixel runs its whole
// budget inside one GPU job.
export const MAX_ITERATIONS = 100000;

/** Mirrors perturbation::pixel_spacing: the finer of the two axes. */
function pixelSpacing({ bounds, zoomOffset, imageWidth, imageHeight }) {
  const scale = 2 ** (2 - bounds.zoom - zoomOffset) * TILE_SPACE_SCALE;
  return Math.min(
    ((bounds.xMax - bounds.xMin) / imageWidth) * scale,
    ((bounds.yMax - bounds.yMin) / imageHeight) * scale,
  );
}

/** Whether the GPU can render this tile request (a TileRenderPayload), and
 * is worth using for it. Everything else renders through wasm. */
export function gpuCovers(payload) {
  const spacing = pixelSpacing(payload);
  return (
    payload.power === 2 &&
    !payload.coloring.distanceEstimate &&
    !payload.coloring.atomDomain &&
    payload.maxIterations <= MAX_ITERATIONS &&
    payload.imageWidth > 1 &&
    payload.imageWidth <= MAX_TILE_SIZE &&
    payload.imageHeight > 1 &&
    payload.imageHeight <= MAX_TILE_SIZE &&
    spacing < MIN_DIRECT_PIXEL_SPACING &&
    spacing >= MIN_GPU_PIXEL_SPACING
  );
}

/** The device's hardware WebGPU adapter, or null when it has none (a
 * software fallback adapter is slower than the wasm renderer). */
export async function requestHardwareAdapter() {
  const adapter = await navigator.gpu?.requestAdapter({
    powerPreference: "high-performance",
  });
  const isFallback =
    adapter?.info?.isFallbackAdapter || adapter?.isFallbackAdapter;
  return adapter && !isFallback ? adapter : null;
}
