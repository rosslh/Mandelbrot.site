// What the current device can do. Everything here checks for the capability
// itself, never the browser's name.

/** The layout for phones, either way up: a toolbar with panels that open from
 * it. Must match $compact in css/_media.scss. */
export const COMPACT_LAYOUT_QUERY = "(max-width: 800px), (max-height: 500px)";

export function isCompactLayout(): boolean {
  return window.matchMedia(COMPACT_LAYOUT_QUERY).matches;
}

/** Whether the main way to point is a finger. A laptop with a touchscreen
 * says no; its touches are recognized one by one (lastInputWasTouch). */
export function isTouchPrimary(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

let lastPointerType = "";
for (const type of ["pointerdown", "pointermove"] as const) {
  window.addEventListener(
    type,
    (event) => {
      lastPointerType = event.pointerType;
    },
    { capture: true, passive: true },
  );
}

/** Whether the latest pointer input was a finger. Browsers follow a tap with
 * imitation mouse events, which this tells apart from a real mouse. */
export function lastInputWasTouch(): boolean {
  return lastPointerType === "touch";
}

/** Copies text, reporting whether it worked. The clipboard is missing on
 * insecure origins and can be denied. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether to share links through the system's share sheet: on touch devices
 * that have one. Elsewhere copying the link is quicker. */
export function canShareLinks(): boolean {
  return isTouchPrimary() && typeof navigator.share === "function";
}

/** Whether the system's share sheet accepts these files. */
export function canShareFiles(files: File[]): boolean {
  return (
    isTouchPrimary() &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function" &&
    navigator.canShare({ files })
  );
}

/** Opens the system's share sheet. Returns whether it opened; the user
 * closing it without sharing still counts. */
export async function openShareSheet(data: ShareData): Promise<boolean> {
  try {
    await navigator.share(data);
    return true;
  } catch (error) {
    return error instanceof DOMException && error.name === "AbortError";
  }
}

/** Whether the browser can really draw on a canvas of this size. Past its
 * limit (low on phones and tablets) a canvas silently stays blank, so draw in
 * the far corner and read it back. */
export function canDrawCanvas(width: number, height: number): boolean {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      return false;
    }
    context.fillRect(width - 1, height - 1, 1, 1);
    return context.getImageData(width - 1, height - 1, 1, 1).data[3] !== 0;
  } catch {
    return false;
  } finally {
    releaseCanvas(canvas);
  }
}

/** An image from the RGBA bytes a worker returned. */
export function imageDataFrom(
  bytes: Uint8Array,
  width: number,
  height: number,
): ImageData {
  return new ImageData(Uint8ClampedArray.from(bytes), width, height);
}

/** Frees a canvas's memory now rather than at garbage collection: iOS caps
 * the total held by all canvases. */
export function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

/** Runs a long task with the screen kept on, where supported: a phone that
 * locks itself suspends the page and the task with it. */
export async function withScreenAwake<T>(task: () => Promise<T>): Promise<T> {
  const lock = navigator.wakeLock?.request("screen").catch((): null => null);
  try {
    return await task();
  } finally {
    void lock?.then((held) => held?.release());
  }
}
