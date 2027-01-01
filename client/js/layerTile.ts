// Turns a rendered layer tile into its pieces of the video's frames: colors
// the samples with each frame's own coloring, then averages them down to
// output pixels (mandelbrot/src/sample_average.rs). Runs in the render worker,
// right after the tile is rendered, so the samples never leave it.

import type { LayerTile } from "./frameLayers";
import type { ColoringOptions, FrameColoring } from "./protocol";

/** A tile's samples as entries in a color table, on the wasm side. */
type IndexedSamples = {
  color_table(coloring: ColoringOptions, distanceScale: number): Float32Array;
  steady_color_table(
    coloring: ColoringOptions,
    mapping: Float64Array,
    strength: number,
  ): Float32Array;
  average_piece(
    table: Float32Array,
    left: number,
    top: number,
    density: number,
    x: number,
    y: number,
    width: number,
    height: number,
    frameWidth: number,
    frameHeight: number,
  ): Uint8Array;
  free(): void;
};

export type LayerTileMaths = {
  IndexedSamples: new (
    values: Float32Array,
    columns: number,
    coloring: ColoringOptions,
  ) => IndexedSamples;
};

/** How finely the widest frame that uses a tile samples it, per axis. Distance
 * estimates are measured at that frame's zoom: they saturate, so they can be
 * remeasured for a deeper frame but not for a wider one. */
export function widestDensity(tile: LayerTile): number {
  return Math.max(...tile.pieces.map(({ density }) => density));
}

/** The RGBA bytes of every piece of a tile, in order. `colorings` holds each
 * piece's coloring. */
export function composeLayerTile(
  values: Float32Array,
  tile: LayerTile,
  colorings: FrameColoring[],
  frameWidth: number,
  frameHeight: number,
  maths: LayerTileMaths,
): Uint8Array[] {
  const samples = new maths.IndexedSamples(
    values,
    tile.columns,
    colorings[0].coloring,
  );
  try {
    const widest = widestDensity(tile);
    // Frames that share a coloring share its table, unless the colors depend on
    // the frame's zoom too, as distance estimates do.
    const tables = new Map<FrameColoring, Float32Array>();
    const tableFor = (frame: FrameColoring, density: number) => {
      const { coloring, steady } = frame;
      let table = tables.get(frame);
      if (!table || coloring.distanceEstimate) {
        table = steady
          ? samples.steady_color_table(
              coloring,
              steady.mapping,
              steady.strength,
            )
          : samples.color_table(coloring, widest / density);
        tables.set(frame, table);
      }
      return table;
    };

    return tile.pieces.map(({ x, y, width, height, density }, index) =>
      samples.average_piece(
        tableFor(colorings[index], density),
        tile.left,
        tile.top,
        density,
        x,
        y,
        width,
        height,
        frameWidth,
        frameHeight,
      ),
    );
  } finally {
    // Not garbage collected.
    samples.free();
  }
}
