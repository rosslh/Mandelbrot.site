import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ExportColors, ExportPreview } from "../ImageSaver";
import { useApp } from "./AppContext";

export type ImageSize = { width: number; height: number };

// Long enough that typing a dimension renders once, not once per digit.
const RENDER_DELAY_MS = 250;

/** The save dialog's preview: the framing and colors the saved file will
 * have. Mounted only while the dialog is open. A change of size or view
 * renders again; a change of colors only recolors the cached escape values.
 * The last good preview stays up until its replacement is ready, and a
 * failure only affects the preview, never saving. */
export function SaveImagePreview({
  size,
  colors,
}: {
  size: ImageSize;
  colors: ExportColors;
}): JSX.Element {
  const { map } = useApp();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [hasImage, setHasImage] = useState(false);
  const [failed, setFailed] = useState(false);
  const [viewVersion, setViewVersion] = useState(0);

  // The dialog is modal, so the view can't be navigated while it is up, but
  // resizing the window still changes the area being saved.
  useEffect(() => {
    const onViewChange = () => setViewVersion((version) => version + 1);
    map.on("resize moveend", onViewChange);
    return () => {
      map.off("resize moveend", onViewChange);
    };
  }, [map]);

  const { width, height } = size;
  const isFirstRender = useRef(true);
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(
      () => {
        map.imageSaver
          .renderPreview(width, height)
          .then((rendered) => {
            if (!stale) {
              setPreview(rendered);
              setFailed(false);
            }
          })
          .catch((error: unknown) => {
            if (!stale) {
              console.error("Save preview failed:", error);
              setFailed(true);
            }
          });
      },
      isFirstRender.current ? 0 : RENDER_DELAY_MS,
    );
    isFirstRender.current = false;
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [map, width, height, viewVersion]);

  // The on-screen mapping can still settle after the dialog opens (tiles
  // finishing, then the fit that follows), and a save uses whatever is on
  // screen when it starts. Reading the signals here re-renders on each change.
  const { paletteMinIter, paletteMaxIter } = map.store.signals;
  const paletteMin = paletteMinIter.value;
  const paletteMax = paletteMaxIter.value;
  const paletteCdf = map.paletteCdfSignal.value;
  useEffect(() => {
    if (preview === null) {
      return;
    }
    let stale = false;
    map.imageSaver
      .colorPreview(preview, colors)
      .then((image) => {
        const canvas = canvasRef.current;
        if (stale || !canvas) {
          return;
        }
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext("2d")?.putImageData(image, 0, 0);
        setHasImage(true);
      })
      .catch((error: unknown) => {
        if (!stale) {
          console.error("Save preview failed:", error);
          setFailed(true);
        }
      });
    return () => {
      stale = true;
    };
  }, [map, preview, colors, paletteMin, paletteMax, paletteCdf]);

  return (
    <div id="saveImagePreview">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label="Preview of the saved image"
        hidden={!hasImage}
      ></canvas>
      {!hasImage && (
        <span class="secondary">
          {failed ? "Preview unavailable" : "Rendering preview..."}
        </span>
      )}
    </div>
  );
}
