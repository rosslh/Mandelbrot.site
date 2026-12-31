// What the WebGPU renderer can draw, where it is worth it, and on which
// devices. Shared by the main thread, which routes each tile and explains the
// route (see MandelbrotMap.drawsOnGpu), and gpu.js, the lazy worker chunk that
// does the rendering. Kept free of imports so the bench page can load it as is.

// Tile-space scale shared with the wasm renderer (perturbation.rs
// TILE_SPACE_SCALE): 200 / 128.
const TILE_SPACE_SCALE = 200 / 128;

// Where the wasm switches from direct f64 to its slower perturbation renderer
// (perturbation.rs MIN_DIRECT_PIXEL_SPACING): zoom 46 at 200px tiles. The GPU
// is much faster from there on; above it, which one wins depends on the view
// and the device (bench/LOG.md 2026-12-30).
const MIN_DIRECT_PIXEL_SPACING = 2 ** -50;

// The finest spacing the GPU draws: zoom 60 plus half a step, the deepest
// views the accuracy gate has passed. There is no coarse limit.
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

/** Why the GPU cannot draw this tile request (a TileRenderPayload), worded
 * for the renderer setting's status, or null when it can. */
export function gpuLimit(payload) {
  if (payload.power !== 2) return "needs power 2";
  if (payload.coloring.distanceEstimate || payload.coloring.atomDomain) {
    return "needs standard coloring";
  }
  if (Math.max(payload.imageWidth, payload.imageHeight) > MAX_TILE_SIZE) {
    return "needs 1× supersampling or lower";
  }
  if (payload.maxIterations > MAX_ITERATIONS) return "over 100,000 iterations";
  if (pixelSpacing(payload) < MIN_GPU_PIXEL_SPACING) return "too deep";
  return null;
}

/** Whether the Auto renderer prefers the GPU for a request it can draw. */
export function prefersGpu(payload) {
  return pixelSpacing(payload) < MIN_DIRECT_PIXEL_SPACING;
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
