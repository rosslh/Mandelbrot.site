// The "Renderer" preference (issue #58): saved on the device rather than in
// share links, because the right choice depends on the hardware, not the view.
//
// On a local development host, `?lane=auto`, `gpu` or `wasm` overrides it for
// one load without saving, so the benchmarks and tests can time and check
// either renderer, and `&gpuFail=<mode>` injects a GPU failure (see gpu.js
// createGpuLane). The deployed site ignores both.

import { effect, Signal } from "@preact/signals";
import * as L from "leaflet";
import { requestHardwareAdapter } from "../gpuSupport";

const STORAGE_KEY = "mandelbrot-renderer";
// The checkbox this setting replaced: "true" meant what Auto means now.
const OLD_STORAGE_KEY = "mandelbrot-use-gpu";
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
  return localStorage.getItem(OLD_STORAGE_KEY) === "true" ? "auto" : "cpu";
}

/** Saves the preference whenever it changes, crash or click alike. */
export function persistRenderer(renderer: Signal<string>) {
  if (!forcedLane) {
    effect(() => localStorage.setItem(STORAGE_KEY, renderer.value));
    localStorage.removeItem(OLD_STORAGE_KEY);
  }
}

/** Whether to offer the setting: the browser has a usable hardware GPU.
 * Phones are left out until they have been tested. */
export async function isGpuAvailable(): Promise<boolean> {
  if (L.Browser.mobile) {
    return false;
  }
  try {
    return (await requestHardwareAdapter()) !== null;
  } catch {
    return false;
  }
}
