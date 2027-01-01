// WebGPU tile renderer: the worker-side chunk behind the "Renderer" setting
// (issue #58). Loaded only when a worker is first asked for a GPU tile, so
// loads that never use the GPU pay nothing for it.
//
// Owns the device and its failure policy; the kernel itself is gpuPerturb.js.
// It returns a tile's escape values, which worker.js colors through the wasm
// recolor path, so a GPU tile and a wasm tile with the same values color
// identically.
//
// Failure policy: a GPU failure must never cost the user a tile. Every error
// is thrown to the tile layer, which renders that tile through wasm. Errors
// that mean the GPU itself is unusable (it would not start, was lost while
// rendering, or stopped making progress) are GpuStoppedErrors, which also
// set the renderer to CPU.

import { createPerturbKernel } from "./gpuPerturb.js";
import { requestHardwareAdapter } from "./gpuSupport.js";

export { gpuLimit, prefersGpu } from "./gpuSupport.js";

// How long the GPU may go without starting, or without finishing a job,
// before it counts as hung. Both take milliseconds on a fast GPU, but a slow
// one can spend seconds compiling shaders, and a job may wait for two from
// every other worker (gpuPerturb.js MAX_JOB_STEPS).
const TIMEOUT_MS = 15000;

// A lost device rejects pending work and reports the loss in no particular
// order, so a failed render waits this long for the report.
const LOSS_REPORT_MS = 50;

export class GpuStoppedError extends Error {
  name = "GpuStoppedError";
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const never = () => new Promise(() => {});

/** Runs `work(onProgress)`, rejecting once TIMEOUT_MS pass without progress. */
async function withWatchdog(work) {
  let timer;
  let expire;
  const expired = new Promise((_, reject) => {
    expire = () => reject(new GpuStoppedError("GPU timed out"));
  });
  const onProgress = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, TIMEOUT_MS);
  };
  onProgress();
  try {
    return await Promise.race([work(onProgress), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Starts the GPU and builds the kernel, or throws a GpuStoppedError.
 *
 * `maths` is the Rust module, which does the CPU's share of each tile.
 *
 * `inject` is a test-only failure (gpuPreference.ts): "shader" (invalid
 * WGSL), "start-hang" (starting never finishes), "lost" (the device is
 * destroyed once ready), "render-hang" (rendering never finishes), "tile"
 * (every render after the first throws while the device stays up) or
 * "drop-<job>" (that GPU job is lost without an error, see gpuPerturb.js). */
export async function createGpuLane({ maths, inject = null }) {
  let device = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    device?.destroy();
  };

  const start = async () => {
    const adapter = await requestHardwareAdapter();
    if (!adapter) throw new Error("No hardware WebGPU adapter");
    device = await adapter.requestDevice();
    if (stopped) stop();
    device.lost.then(() => {
      stopped = true;
    });
    if (inject === "start-hang") await never();
    return createPerturbKernel(device, maths, {
      breakShader: inject === "shader",
      dropJob: inject?.startsWith("drop-") ? inject.slice(5) : null,
    });
  };

  let kernel;
  try {
    kernel = await withWatchdog(start);
  } catch (error) {
    stop();
    throw new GpuStoppedError(`GPU did not start: ${error.message}`);
  }
  if (inject === "lost") device.destroy();

  let renders = 0;
  return {
    /** False once the device is gone; a new lane may still work. */
    get usable() {
      return !stopped;
    },
    /** Renders one tile's escape values. Resolves to { values, minIter,
     * maxIter, tier }, with the iteration stats null for a fully interior
     * tile, as wasm reports them. */
    async renderValues(payload) {
      if (inject === "tile" && renders++ > 0) {
        throw new Error("Injected GPU tile failure");
      }
      try {
        return await withWatchdog((onProgress) =>
          inject === "render-hang"
            ? never()
            : kernel.renderValues(payload, onProgress),
        );
      } catch (error) {
        if (error instanceof GpuStoppedError) stop();
        else await Promise.race([device.lost, delay(LOSS_REPORT_MS)]);
        throw stopped
          ? new GpuStoppedError(`GPU stopped: ${error.message}`)
          : error;
      }
    },
  };
}
