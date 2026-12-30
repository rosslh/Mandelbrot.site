import { releaseCanvas } from "./device";
import { deliverFile } from "./fileDelivery";
import type MandelbrotMap from "./MandelbrotMap";
import {
  buildShareParams,
  buildShareUrl,
  coloringOptions,
  isFixedPaletteMethod,
  MandelbrotConfig,
} from "./config";
import { fittedCdfForRender, fittedRangeForRender } from "./TileCache";
import { embedTextChunks } from "./pngMetadata";
import { buildZip, encodeNpyFloat32 } from "./dataExport";
import {
  ColoringOptions,
  MandelbrotResponse,
  OptimiseRequest,
  OptimiseResponse,
  TileRect,
} from "./protocol";

type ColumnLayout = { subBounds: TileRect; width: number; xOffset: number };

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
    const bounds = this.adjustBoundsForAspectRatio(
      this.map.mapBoundsInTileSpace,
      totalWidth,
      totalHeight,
    );
    const mapping =
      colors === "fit"
        ? this.fitMapping(
            await this.renderPreview(totalWidth, totalHeight),
            onScreen,
          )
        : onScreen;
    const imageCanvases = await this.generateImageColumns(
      bounds,
      totalWidth,
      totalHeight,
      coloringOptions(mapping.config, mapping.paletteCdf),
    );
    const finalCanvas = this.combineImageColumns(
      imageCanvases,
      totalWidth,
      totalHeight,
    );
    await this.saveCanvasAsImage(
      finalCanvas,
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
      this.adjustBoundsForAspectRatio(
        this.map.mapBoundsInTileSpace,
        totalWidth,
        totalHeight,
      ),
      width,
      height,
      true,
      undefined,
      coloringOptions(this.map.config),
      this.map.regionRenderer.viewPixelRatio(width, height),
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
    return new ImageData(
      Uint8ClampedArray.from(image),
      preview.width,
      preview.height,
    );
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
    const range = config.paletteAutoFit
      ? fittedRangeForRender(response, width, height)
      : null;
    const window = range ?? {
      min: config.paletteMinIter,
      max: config.paletteMaxIter,
    };
    return {
      config: {
        ...config,
        paletteMinIter: window.min,
        paletteMaxIter: window.max,
      },
      paletteCdf: fittedCdfForRender(
        response,
        width,
        height,
        window,
        config.histogramColoring / 100,
      ),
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
    const bounds = this.adjustBoundsForAspectRatio(
      this.map.mapBoundsInTileSpace,
      totalWidth,
      totalHeight,
    );

    const columns = this.columnLayout(bounds, totalWidth);
    const pixelRatio = this.map.regionRenderer.viewPixelRatio(
      totalWidth,
      totalHeight,
    );
    const columnValues = await Promise.all(
      columns.map((column) =>
        this.map.regionRenderer.renderValues(
          column.subBounds,
          column.width,
          totalHeight,
          pixelRatio,
        ),
      ),
    );

    const values = this.stitchColumnValues(
      columns,
      columnValues,
      totalWidth,
      totalHeight,
    );

    const npy = encodeNpyFloat32(values, totalHeight, totalWidth);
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
    const metadataBytes = new TextEncoder().encode(
      JSON.stringify(metadata, null, 2),
    );

    const zip = buildZip([
      { name: "data.npy", data: npy },
      { name: "metadata.json", data: metadataBytes },
    ]);

    const blob = new Blob([zip], { type: "application/zip" });

    // Deep-zoom coordinates can be hundreds of digits; keep filenames sane.
    const truncate = (value: string) =>
      value.length > 24 ? value.slice(0, 24) : value;

    deliverFile(
      blob,
      `mandelbrot${Date.now()}_r${truncate(config.re)}_im${truncate(
        config.im,
      )}_z${config.zoom}_data.zip`,
    );
  }

  private adjustBoundsForAspectRatio(
    bounds: TileRect,
    totalWidth: number,
    totalHeight: number,
  ): TileRect {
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

  /** Splits the render into 24 vertical columns for parallelism across the
   * worker pool. Every column is `columnWidth` wide except the last, which is
   * clamped so the columns tile the full width exactly (`ceil` can otherwise
   * overshoot `totalWidth`). Shared by the image and raw-data exports so both
   * carve up the view identically. */
  private columnLayout(bounds: TileRect, totalWidth: number): ColumnLayout[] {
    const numColumns = 24;
    const columnWidth = Math.ceil(totalWidth / numColumns);
    const xDiff = bounds.xMax - bounds.xMin;

    const columns: ColumnLayout[] = [];
    for (let i = 0; i < numColumns; i++) {
      const xOffset = columnWidth * i;
      if (xOffset >= totalWidth) {
        break;
      }
      const width = Math.min(columnWidth, totalWidth - xOffset);
      columns.push({
        subBounds: {
          ...bounds,
          xMin: bounds.xMin + xDiff * (xOffset / totalWidth),
          xMax: bounds.xMin + xDiff * ((xOffset + width) / totalWidth),
        },
        width,
        xOffset,
      });
    }

    return columns;
  }

  /** Renders the export's columns straight to canvases. The coloring is
   * passed explicitly, rather than inherited from the map, so every column
   * shares the one mapping resolved when the export started: the live window
   * and equalization table can be refit while the columns render, which would
   * seam the image where the mapping changed. */
  private generateImageColumns(
    bounds: TileRect,
    totalWidth: number,
    totalHeight: number,
    coloring: ColoringOptions,
  ): Promise<HTMLCanvasElement[]> {
    // The export's resolution relative to the screen, so a distance-estimate
    // export draws the boundary at the on-screen weight (issue #54).
    const pixelRatio = this.map.regionRenderer.viewPixelRatio(
      totalWidth,
      totalHeight,
    );
    return Promise.all(
      this.columnLayout(bounds, totalWidth).map((column) =>
        this.map.regionRenderer.renderToCanvas(
          column.subBounds,
          column.width,
          totalHeight,
          coloring,
          pixelRatio,
        ),
      ),
    );
  }

  /** Stitches per-column row-major value buffers into one row-major
   * `totalHeight x totalWidth` array, for the raw-data export. */
  private stitchColumnValues(
    columns: ColumnLayout[],
    columnValues: Float32Array[],
    totalWidth: number,
    totalHeight: number,
  ): Float32Array {
    const values = new Float32Array(totalWidth * totalHeight);
    columns.forEach((column, i) => {
      const columnBuffer = columnValues[i];
      for (let y = 0; y < totalHeight; y++) {
        const source = columnBuffer.subarray(
          y * column.width,
          (y + 1) * column.width,
        );
        values.set(source, y * totalWidth + column.xOffset);
      }
    });
    return values;
  }

  private combineImageColumns(
    imageCanvases: HTMLCanvasElement[],
    totalWidth: number,
    totalHeight: number,
  ): HTMLCanvasElement {
    const finalCanvas = document.createElement("canvas");
    finalCanvas.width = totalWidth;
    finalCanvas.height = totalHeight;
    const ctx = finalCanvas.getContext("2d");

    if (!ctx) {
      throw new Error("Could not get canvas context for combining columns");
    }

    let xOffset = 0;
    imageCanvases.forEach((canvas) => {
      ctx.drawImage(canvas, xOffset, 0);
      xOffset += canvas.width;
      releaseCanvas(canvas);
    });

    return finalCanvas;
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
  ): ArrayBuffer {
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
    const rawPngBuffer = this.embedViewMetadata(
      await png.arrayBuffer(),
      config,
    );

    let finalBuffer = rawPngBuffer;

    if (optimize) {
      onStartOptimizing?.();
      const optimiseRequest: OptimiseRequest = {
        type: "optimise",
        payload: { buffer: rawPngBuffer },
      };
      finalBuffer = (await this.map.pool.queue((worker) =>
        worker(optimiseRequest),
      )) as OptimiseResponse;
    }

    const blob = new Blob([finalBuffer], { type: "image/png" });

    // Deep-zoom coordinates can be hundreds of digits; keep filenames sane.
    const truncate = (value: string) =>
      value.length > 24 ? value.slice(0, 24) : value;

    deliverFile(
      blob,
      `mandelbrot${Date.now()}_r${truncate(config.re)}_im${truncate(
        config.im,
      )}_z${config.zoom}.png`,
    );
  }
}

export default ImageSaver;
