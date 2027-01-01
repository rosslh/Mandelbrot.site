// The "Renderer" preference (issue #58): saved on the device rather than in
// share links, because the right choice depends on the hardware, not the view.
//
// On a local development host, `?lane=auto`, `gpu` or `wasm` overrides it for
// one load without saving, so the benchmarks and tests can time and check
// either renderer, and `&gpuFail=<mode>` injects a GPU failure (see gpu.js
// createGpuLane). The deployed site ignores both.

import { effect, Signal } from "@preact/signals";
import * as L from "leaflet";
import { defaultConfig } from "../config";
import { requestHardwareAdapter } from "../gpuSupport";

const STORAGE_KEY = "mandelbrot-renderer-choice";
// Until Auto became the default (2027-01-01), every visit saved the renderer
// under the first key, chosen or not, so only "gpu" there is a choice. The
// second was a checkbox that meant what Auto means now.
const OLD_STORAGE_KEY = "mandelbrot-renderer";
const OLDEST_STORAGE_KEY = "mandelbrot-use-gpu";
// How long to wait for the browser to say whether it has a usable GPU.
const DETECTION_TIMEOUT_MS = 2000;
const RENDERERS = ["auto", "cpu", "gpu"];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Read once at module load, before the client strips the share URL.
const localParams = new URLSearchParams(
  LOCAL_HOSTS.has(location.hostname) ? location.search : "",
);
const forcedLane = localParams.get("lane");

export const gpuFailureInjection = localParams.get("gpuFail");

export function loadRenderer(): string {
  if (forcedLane) {
    return forcedLane === "wasm" ? "cpu" : forcedLane;
  }
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved && RENDERERS.includes(saved)) {
    return saved;
  }
  return localStorage.getItem(OLD_STORAGE_KEY) === "gpu"
    ? "gpu"
    : defaultConfig.renderer;
}

/** Saves the preference whenever it changes, crash or click alike. The
 * default is not saved, so it can change for everyone who never chose. */
export function persistRenderer(renderer: Signal<string>) {
  if (!forcedLane) {
    effect(() => {
      if (renderer.value === defaultConfig.renderer) {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, renderer.value);
      }
    });
    localStorage.removeItem(OLD_STORAGE_KEY);
    localStorage.removeItem(OLDEST_STORAGE_KEY);
  }
}

async function detectGpu(): Promise<boolean> {
  if (L.Browser.mobile) {
    return false;
  }
  const timeout = new Promise<null>((resolve) =>
    setTimeout(() => resolve(null), DETECTION_TIMEOUT_MS),
  );
  try {
    return (await Promise.race([requestHardwareAdapter(), timeout])) !== null;
  } catch {
    return false;
  }
}

let detection: Promise<boolean> | null = null;

/** Whether the browser has a usable hardware GPU, which decides both whether
 * to offer the setting and whether any tile may use the GPU. Phones are left
 * out until they have been tested. Asked once per load. */
export function isGpuAvailable(): Promise<boolean> {
  detection ??= detectGpu();
  return detection;
}
