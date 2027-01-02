import { buildZip, embedTextChunks, encodeNpyFloat32 } from "./binaryFiles";
import {
  buildShareParams,
  buildShareUrl,
  coloringOptions,
  isFixedPaletteMethod,
  MandelbrotConfig,
} from "./config";
import { imageDataFrom, releaseCanvas } from "./device";
import { deliverFile, exportFilename } from "./fileDelivery";
import type MandelbrotMap from "./MandelbrotMap";
import type { MandelbrotResponse, TileRect } from "./protocol";
import type { RenderOptions } from "./RegionRenderer";
import { buildPaletteCdf, measureRender } from "./TileCache";

// Splits an export into this many vertical columns, rendered in parallel.
const COLUMNS = 24;

/** How a saved image is colored: "screen" keeps the on-screen mapping, so
 * everything visible keeps its colors and added area continues them; "fit"
 * refits the mapping to the whole saved image. */
export type ExportColors = "screen" | "fit";

/** A color mapping resolved for an export: the config carrying the palette
 * window actually used, plus its equalization table (null for linear). */
type ResolvedMapping = {
  config: MandelbrotConfig;
  paletteCdf: Float32Array | null;
};

/** A small render of the whole export, kept with its escape values so either
 * color choice can be applied without rendering again. */
export type ExportPreview = {
  width: number;
  height: number;
  response: MandelbrotResponse;
};

// The preview's longer side, in render pixels. This is also the resolution
// "fit" exports measure their mapping at, whatever size is being saved (see
// fitMapping), so it is deliberately not scaled by the device pixel ratio.
const PREVIEW_LONG_SIDE = 640;

/** Whether the two export color choices can differ for this config. The
 * fixed-palette methods have no mapping to refit, and a manual window with a
 * linear mapping leaves nothing to fit. */
export function canFitExportColors(config: MandelbrotConfig): boolean {
  return (
    !isFixedPaletteMethod(config) &&
    (config.paletteAutoFit || config.histogramColoring > 0)
  );
}

class ImageSaver {
  private map: MandelbrotMap;

  constructor(map: MandelbrotMap) {
    this.map = map;
  }

  async saveVisibleImage(
    totalWidth: number,
    totalHeight: number,
    optimize: boolean,
    colors: ExportColors,
    onStartOptimizing?: () => void,
  ) {
    // Snapshot the mapping once for the whole export: the auto palette fit
    // and navigation rewrite the live config and table while the columns
    // render, and both the coloring and the metadata must describe one point
    // in time.
    const onScreen = this.screenMapping();
    const bounds = this.exportBounds(totalWidth, totalHeight);
    const mapping =
      colors === "fit"
        ? this.fitMapping(
            await this.renderPreview(totalWidth, totalHeight),
            onScreen,
          )
        : onScreen;
    const canvas = document.createElement("canvas");
    canvas.width = totalWidth;
    canvas.height = totalHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not get canvas context for the image");
    }
    // The coloring is passed explicitly, so that every column shares the one
    // mapping resolved above: the live one can be refit while they render,
    // which would seam the image where it changed.
    await this.renderColumns(
      bounds,
      totalWidth,
      totalHeight,
      { coloring: coloringOptions(mapping.config, mapping.paletteCdf) },
      ({ image }, x, width) =>
        context.putImageData(imageDataFrom(image, width, totalHeight), x, 0),
    );
    await this.saveCanvasAsImage(
      canvas,
      mapping.config,
      optimize,
      onStartOptimizing,
    );
  }

  /** Renders the whole export at preview size, for its escape values. The
   * framing comes from the requested dimensions, not the (rounded) preview
   * ones, so it is exactly the saved file's. */
  async renderPreview(
    totalWidth: number,
    totalHeight: number,
  ): Promise<ExportPreview> {
    const scale = PREVIEW_LONG_SIDE / Math.max(totalWidth, totalHeight);
    const width = Math.max(1, Math.round(totalWidth * scale));
    const height = Math.max(1, Math.round(totalHeight * scale));
    const response = await this.map.regionRenderer.renderRegion(
      this.exportBounds(totalWidth, totalHeight),
      width,
      height,
      {
        includeValues: true,
        coloring: coloringOptions(this.map.config),
        pixelRatio: this.map.regionRenderer.viewPixelRatio(width, height),
      },
    );
    return { width, height, response };
  }

  /** Colors a preview as a save made right now would be, from its cached
   * escape values. */
  async colorPreview(
    preview: ExportPreview,
    colors: ExportColors,
  ): Promise<ImageData> {
    const onScreen = this.screenMapping();
    const { config, paletteCdf } =
      colors === "fit" ? this.fitMapping(preview, onScreen) : onScreen;
    const { values } = preview.response;
    if (!values) {
      throw new Error("Preview render did not return escape values");
    }
    const image = await this.map.regionRenderer.recolor(
      values,
      coloringOptions(config, paletteCdf),
    );
    return imageDataFrom(image, preview.width, preview.height);
  }

  /** The mapping currently on screen: the palette window plus the map's
   * viewport-global equalization table. */
  private screenMapping(): ResolvedMapping {
    return {
      config: this.map.configSnapshot(),
      paletteCdf: this.map.paletteCdf,
    };
  }

  /** The mapping refit to a whole export: its own palette window under
   * auto-fit (a manual window is the user's and never moves), then its own
   * equalization table over that window. Always measured on the preview-size
   * render, never the full-size one: high color densities amplify the small
   * differences between fits made at two resolutions, and the saved file has
   * to match the preview the choice was made from. */
  private fitMapping(
    { width, height, response }: ExportPreview,
    { config, paletteCdf }: ResolvedMapping,
  ): ResolvedMapping {
    if (!canFitExportColors(config)) {
      return { config, paletteCdf };
    }

    // Null when nothing in the export escaped; any window colors that alike.
    const stats = measureRender(response, width, height);
    const window = (config.paletteAutoFit && stats?.fitted) || {
      min: config.paletteMinIter,
      max: config.paletteMaxIter,
    };
    return {
      config: {
        ...config,
        paletteMinIter: window.min,
        paletteMaxIter: window.max,
      },
      paletteCdf:
        stats && buildPaletteCdf(stats, window, config.histogramColoring / 100),
    };
  }

  /** Exports the current view's per-pixel escape values (issue #47) as a ZIP
   * bundling a NumPy `.npy` float32 array and a JSON sidecar of the view
   * parameters, so researchers get the raw numbers alongside the rasterized
   * PNG. The value at row `y`, column `x` is the smoothed escape value used
   * for coloring (or the raw iteration count when smooth coloring is off);
   * interior pixels are `Infinity`. Reuses the image export's column layout
   * and bounds handling so the data matches what a PNG of the same view would
   * show. */
  async saveVisibleData(totalWidth: number, totalHeight: number) {
    // Snapshotted for the same reason as the image export above.
    const config = this.map.configSnapshot();
    const values = new Float32Array(totalWidth * totalHeight);
    await this.renderColumns(
      this.exportBounds(totalWidth, totalHeight),
      totalWidth,
      totalHeight,
      { includeValues: true, includeImage: false },
      (response, x, width) => {
        if (!response.values) {
          throw new Error("Render did not return escape values");
        }
        for (let y = 0; y < totalHeight; y++) {
          values.set(
            response.values.subarray(y * width, (y + 1) * width),
            y * totalWidth + x,
          );
        }
      },
    );

    const pinned = this.pinnedConfig(config);
    const metadata = {
      software: "Mandelbrot.site",
      url: buildShareUrl(pinned),
      params: buildShareParams(pinned),
      width: totalWidth,
      height: totalHeight,
      smoothColoring: config.smoothColoring,
      // What each value means, so the file is self-describing without the app.
      valueDescription: config.smoothColoring
        ? "Smoothed escape value (fractional iteration count); Infinity for interior pixels."
        : "Raw escape iteration count; Infinity for interior pixels.",
      layout: "Row-major float32, shape (height, width), indexed as [y][x].",
    };
    const zip = buildZip([
      {
        name: "data.npy",
        data: encodeNpyFloat32(values, totalHeight, totalWidth),
      },
      {
        name: "metadata.json",
        data: [new TextEncoder().encode(JSON.stringify(metadata, null, 2))],
      },
    ]);
    deliverFile(zip, exportFilename(config, "_data.zip"));
  }

  /** The current view, extended about its center to an export's aspect
   * ratio. */
  private exportBounds(totalWidth: number, totalHeight: number): TileRect {
    const bounds = this.map.mapBoundsInTileSpace;
    const imageAspectRatio = totalWidth / totalHeight;
    const boundsAspectRatio =
      (bounds.xMax - bounds.xMin) / (bounds.yMax - bounds.yMin);

    const adjustedBounds = { ...bounds };

    if (imageAspectRatio < boundsAspectRatio) {
      const newHeight = (bounds.xMax - bounds.xMin) / imageAspectRatio;
      const yCenter = (bounds.yMin + bounds.yMax) / 2;
      adjustedBounds.yMin = yCenter - newHeight / 2;
      adjustedBounds.yMax = yCenter + newHeight / 2;
    } else if (imageAspectRatio > boundsAspectRatio) {
      const newWidth = (bounds.yMax - bounds.yMin) * imageAspectRatio;
      const xCenter = (bounds.xMin + bounds.xMax) / 2;
      adjustedBounds.xMin = xCenter - newWidth / 2;
      adjustedBounds.xMax = xCenter + newWidth / 2;
    }

    return adjustedBounds;
  }

  /** Renders an export in columns, handing each to `onColumn` with its left
   * edge and width. Every column is as wide as the first except the last, which
   * makes up the rest of the width. */
  private async renderColumns(
    bounds: TileRect,
    totalWidth: number,
    totalHeight: number,
    options: RenderOptions,
    onColumn: (response: MandelbrotResponse, x: number, width: number) => void,
  ) {
    const { regionRenderer } = this.map;
    const columnWidth = Math.ceil(totalWidth / COLUMNS);
    const xDiff = bounds.xMax - bounds.xMin;
    // The export's resolution relative to the screen, so a distance-estimate
    // export draws the boundary at the on-screen weight (issue #54).
    const pixelRatio = regionRenderer.viewPixelRatio(totalWidth, totalHeight);

    const columns: Promise<void>[] = [];
    for (let x = 0; x < totalWidth; x += columnWidth) {
      const width = Math.min(columnWidth, totalWidth - x);
      const column = {
        ...bounds,
        xMin: bounds.xMin + xDiff * (x / totalWidth),
        xMax: bounds.xMin + xDiff * ((x + width) / totalWidth),
      };
      columns.push(
        regionRenderer
          .renderRegion(column, width, totalHeight, { ...options, pixelRatio })
          .then((response) => onColumn(response, x, width)),
      );
    }
    await Promise.all(columns);
  }

  /** The config with its palette window pinned for serialization. Under
   * auto-fit the window values are viewport-fitted state that an opener's
   * own refit would replace — their window size and aspect differ, so their
   * fit does too — while an export exists to reproduce this render, so its
   * metadata marks the range manual with the values actually used: the
   * on-screen window, or the refit one when the colors were fit to the image.
   * (Under histogram coloring the equalization table is still rebuilt from
   * the opener's visible distribution, so regeneration there is close rather
   * than exact; the table is viewport state with no serial form.) */
  private pinnedConfig(config: MandelbrotConfig): MandelbrotConfig {
    return { ...config, paletteAutoFit: false };
  }

  /** Embeds the full, untruncated view parameters into the PNG as tEXt
   * chunks so a saved image stays regenerable even after it is renamed. The
   * share URL and the JSON blob are both derived from `buildShareParams`,
   * the same serialization the share button uses, so they never drift — but
   * with the palette window pinned (see pinnedConfig). Runs before the
   * optional oxipng pass, which preserves text chunks. */
  private embedViewMetadata(
    pngBuffer: ArrayBuffer,
    config: MandelbrotConfig,
  ): Blob {
    const pinned = this.pinnedConfig(config);
    return embedTextChunks(pngBuffer, [
      { keyword: "Software", text: "Mandelbrot.site" },
      { keyword: "mandelbrot:url", text: buildShareUrl(pinned) },
      {
        keyword: "mandelbrot:params",
        text: JSON.stringify(buildShareParams(pinned)),
      },
    ]);
  }

  private async saveCanvasAsImage(
    canvas: HTMLCanvasElement,
    config: MandelbrotConfig,
    optimize: boolean,
    onStartOptimizing?: () => void,
  ): Promise<void> {
    const png = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    releaseCanvas(canvas);
    if (!png) {
      throw new Error("The browser could not encode an image this large.");
    }
    let file = this.embedViewMetadata(await png.arrayBuffer(), config);
    if (optimize) {
      onStartOptimizing?.();
      const optimized = await this.map.regionRenderer.run({
        type: "optimise",
        payload: { buffer: await file.arrayBuffer() },
      });
      file = new Blob([optimized]);
    }
    deliverFile(
      new Blob([file], { type: "image/png" }),
      exportFilename(config, ".png"),
    );
  }
}

export default ImageSaver;
