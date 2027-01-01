// The site's own coloring of a tile of escape values: the client's palette fit
// and its default settings, for drawing what a visitor would see.
//
// The palette window is fitted to the one tile being judged, which stretches
// the palette at least as much as the site's fit to the whole viewport, so
// differences show up at least as strongly as on the site.

import { fittedRangeForRender } from "../../client/js/TileCache.ts";

// fittedRangeForRender only reads the tile's size off the canvas.
globalThis.document ??= { createElement: () => ({}) };

/** The site's palette window for one tile of values (Infinity = interior),
 * or null when nothing escapes. */
export function paletteWindow(values, width) {
  let minIter = Infinity;
  let maxIter = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (value < minIter) minIter = value;
    if (value > maxIter) maxIter = value;
  }
  return fittedRangeForRender(
    {
      values,
      minIter: maxIter > -Infinity ? Math.ceil(minIter) : null,
      maxIter: maxIter > -Infinity ? Math.ceil(maxIter) : null,
      tier: 0,
    },
    width,
    values.length / width,
  );
}

/** The client's default coloring (config.ts defaultConfig) over a window. */
export function defaultColoring(window) {
  return {
    palette: "turbo",
    reverseColors: false,
    shiftHueAmount: 0,
    saturateAmount: 0,
    lightenAmount: 0,
    colorSpace: 2,
    paletteMinIter: window?.min ?? 0,
    paletteMaxIter: window?.max ?? 200,
    colorDensity: 1,
    paletteOffset: 0,
    distanceEstimate: false,
    atomDomain: false,
  };
}
