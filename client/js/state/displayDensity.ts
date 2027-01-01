import { Signal, signal } from "@preact/signals";

let density: Signal<number> | null = null;

/** The display's devicePixelRatio, kept current through browser zoom and
 * moves between monitors. */
export function displayDensity(): Signal<number> {
  if (density) {
    return density;
  }
  const current = signal(window.devicePixelRatio || 1);
  // The query only matches the ratio it was made for, so each change needs a
  // new one.
  const watch = () => {
    window
      .matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      .addEventListener(
        "change",
        () => {
          current.value = window.devicePixelRatio || 1;
          watch();
        },
        { once: true },
      );
  };
  watch();
  density = current;
  return current;
}
