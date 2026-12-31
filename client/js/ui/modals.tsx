// The app's three <dialog> modals. The `open` attribute is never rendered —
// that would open a dialog non-modally, without the top layer or backdrop —
// so useDialog drives showModal()/close() from the open signals instead.
//
// Busy-state choreography (ported from the old FormModal): while a submitted
// task runs, the submit and cancel buttons are disabled, Escape and
// resubmission are ignored, and the submit button's label reports progress.
// A cancellable task (the zoom animation) keeps its cancel button and Escape
// live, invoking cancellation instead of closing; the task is still
// responsible for finishing (which closes the modal) once it actually stops.

import { saveAs } from "file-saver";
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { canFitExportColors } from "../ImageSaver";
import type { ExportColors } from "../ImageSaver";
import { AnimationCancelledError, AnimationProgress } from "../ZoomAnimator";
import type {
  AnimationColors,
  AnimationKind,
  AnimationSpec,
} from "../animationFrames";
import { logEvent } from "../analytics";
import {
  canDrawCanvas,
  canShareFiles,
  isTouchPrimary,
  openShareSheet,
  withScreenAwake,
} from "../device";
import { readyFiles } from "../fileDelivery";
import type { AnimationQuality } from "../keyframes";
import { applyNumberSetting } from "../state/settingsController";
import { useApp } from "./AppContext";
import { useDialog } from "./hooks";
import { type ChoiceOption, Field, SegmentedChoice } from "./controls";
import { SaveImagePreview } from "./SaveImagePreview";
import type { ImageSize } from "./SaveImagePreview";

function Modal({
  id,
  open,
  onCancel,
  children,
}: {
  id: string;
  open: boolean;
  onCancel: (event: Event) => void;
  children: ComponentChildren;
}): JSX.Element {
  const ref = useDialog(open);

  return (
    <dialog id={id} class="overlay form-modal" ref={ref} onCancel={onCancel}>
      {children}
    </dialog>
  );
}

/** The shared submit/cancel button pair, with the busy label and disabled
 * states. `cancelEnabledWhileBusy` marks a cancellable task. */
function SubmitOrCancel({
  submitId,
  cancelId,
  idleLabel,
  busyLabel,
  busy,
  cancelEnabledWhileBusy = false,
  onCancel,
}: {
  submitId: string;
  cancelId: string;
  idleLabel: string;
  busyLabel: string | null;
  busy: boolean;
  cancelEnabledWhileBusy?: boolean;
  onCancel: () => void;
}): JSX.Element {
  return (
    <div class="submit-or-cancel">
      <button
        type="button"
        id={cancelId}
        class="button-quiet"
        disabled={busy && !cancelEnabledWhileBusy}
        onClick={onCancel}
      >
        Cancel
      </button>
      <button type="submit" id={submitId} disabled={busy}>
        {busy && busyLabel !== null ? busyLabel : idleLabel}
      </button>
    </div>
  );
}

const EXPORT_COLOR_OPTIONS: ChoiceOption<ExportColors>[] = [
  {
    value: "screen",
    label: "Match screen",
    description: "Keeps the colors you see now.",
  },
  {
    value: "fit",
    label: "Fit to image",
    description: "Spreads the palette across the whole saved image.",
  },
];

const ANIMATION_KIND_OPTIONS: ChoiceOption<AnimationKind>[] = [
  { value: "in", label: "Zoom in to here" },
  { value: "out", label: "Zoom out from here" },
];

const ANIMATION_QUALITY_OPTIONS: ChoiceOption<AnimationQuality>[] = [
  {
    value: "standard",
    label: "Standard",
    description: "Smooth, without the sparkle of raw pixels.",
  },
  {
    value: "high",
    label: "High",
    description: "Smoother still. Takes about twice as long to render.",
  },
];

const ANIMATION_COLOR_OPTIONS: ChoiceOption<AnimationColors>[] = [
  {
    value: "steady",
    label: "Keep steady",
    description: "Each point keeps its color for the whole video.",
  },
  {
    value: "adaptive",
    label: "Adapt to each depth",
    description: "Spreads the palette at every depth, so colors shift.",
  },
];

/** The save dialog's dimensions, or null while they are missing or invalid. */
function readImageSize(
  widthInput: HTMLInputElement | null,
  heightInput: HTMLInputElement | null,
): ImageSize | null {
  const width = Number(widthInput?.value);
  const height = Number(heightInput?.value);
  const valid = (value: number) => Number.isInteger(value) && value > 0;
  return valid(width) && valid(height) ? { width, height } : null;
}

/** The size the save dialog starts with: twice the screen's own resolution,
 * or as close to it as the browser can draw. */
function defaultImageSize(): ImageSize {
  const { screen, innerWidth, innerHeight } = window;
  const dpr = window.devicePixelRatio || 1;
  if (!isTouchPrimary()) {
    return {
      width: Math.ceil(screen.width * dpr * 2),
      height: Math.ceil(screen.height * dpr * 2),
    };
  }

  // Some devices report the screen's upright size however they are held.
  const short = Math.min(screen.width, screen.height);
  const long = Math.max(screen.width, screen.height);
  const isWide = innerWidth > innerHeight;
  const sizeAt = (scale: number): ImageSize => ({
    width: Math.ceil((isWide ? long : short) * dpr * scale),
    height: Math.ceil((isWide ? short : long) * dpr * scale),
  });
  const scale = [2, 1.5, 1].find((candidate) => {
    const { width, height } = sizeAt(candidate);
    return canDrawCanvas(width, height);
  });
  return sizeAt(scale ?? 0.5);
}

export function SaveImageModal(): JSX.Element {
  const { map, ui } = useApp();
  const open = ui.saveImageModalOpen.value;
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const widthRef = useRef<HTMLInputElement>(null);
  const heightRef = useRef<HTMLInputElement>(null);
  const exportRawDataRef = useRef<HTMLInputElement>(null);
  const [colors, setColors] = useState<ExportColors>("screen");
  // The last valid dimensions, which the preview keeps showing while an edit
  // is incomplete. Null while the modal is closed.
  const [previewSize, setPreviewSize] = useState<ImageSize | null>(null);
  const optimizeImage = ui.optimizeImage.value;
  // The choice only appears when the two options can differ.
  const { coloringMethod, paletteAutoFit, histogramColoring } =
    map.store.signals;
  const canFitColors = canFitExportColors({
    ...map.config,
    coloringMethod: coloringMethod.value,
    paletteAutoFit: paletteAutoFit.value,
    histogramColoring: histogramColoring.value,
  });

  // Prepare the form's fields each time the modal opens; the optimize
  // preference persists (it lives in uiState), everything else resets — the
  // colors too, since the better choice depends on the view.
  useEffect(() => {
    if (!open) {
      setPreviewSize(null);
      return;
    }
    const defaultSize = defaultImageSize();
    if (widthRef.current) {
      widthRef.current.value = String(defaultSize.width);
    }
    if (heightRef.current) {
      heightRef.current.value = String(defaultSize.height);
    }
    if (exportRawDataRef.current) {
      exportRawDataRef.current.checked = false;
    }
    setColors("screen");
    setPreviewSize(readImageSize(widthRef.current, heightRef.current));
  }, [open]);

  const onSizeInput = () => {
    const size = readImageSize(widthRef.current, heightRef.current);
    if (size) {
      setPreviewSize(size);
    }
  };

  const close = () => {
    if (!busy) {
      ui.saveImageModalOpen.value = false;
    }
  };

  const onSubmit = (event: Event) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const size = readImageSize(widthRef.current, heightRef.current);
    if (!size) {
      return;
    }
    const { width, height } = size;
    if (!canDrawCanvas(width, height)) {
      alert(
        "This browser can't create an image that large. Try a smaller size.",
      );
      return;
    }

    void logEvent(map, "imageSave");

    setBusy(true);
    setBusyLabel("Generating...");
    const shouldOptimize = ui.optimizeImage.peek();
    const shouldExportRawData = exportRawDataRef.current?.checked ?? false;

    withScreenAwake(async () => {
      await map.imageSaver.saveVisibleImage(
        width,
        height,
        shouldOptimize,
        colors,
        shouldOptimize ? () => setBusyLabel("Optimizing...") : undefined,
      );
      if (shouldExportRawData) {
        setBusyLabel("Exporting data...");
        await map.imageSaver.saveVisibleData(width, height);
      }
    })
      .catch((error: unknown) => {
        alert("Error saving image\n\n" + error);
        console.error(error);
      })
      .finally(() => {
        setBusy(false);
        setBusyLabel(null);
        ui.saveImageModalOpen.value = false;
      });
  };

  return (
    <Modal
      id="saveImageModal"
      open={open}
      onCancel={(event) => {
        // Escape can't dismiss the modal while its task runs.
        if (busy) {
          event.preventDefault();
        } else {
          ui.saveImageModalOpen.value = false;
        }
      }}
    >
      <form id="saveImageForm" onSubmit={onSubmit}>
        <h2>Save image</h2>
        {open && previewSize && (
          <SaveImagePreview size={previewSize} colors={colors} />
        )}
        <Field id="imageSizeLabel" label="Size">
          <input
            type="number"
            required
            min="1"
            id="imageWidth"
            name="imageWidth"
            aria-label="Width in pixels"
            ref={widthRef}
            onInput={onSizeInput}
          />
          <span aria-hidden="true">×</span>
          <input
            type="number"
            required
            min="1"
            id="imageHeight"
            name="imageHeight"
            aria-label="Height in pixels"
            ref={heightRef}
            onInput={onSizeInput}
          />
          <span class="form-field-unit">px</span>
        </Field>
        {canFitColors && (
          <Field id="imageColorsLabel" label="Colors">
            <SegmentedChoice
              name="imageColors"
              options={EXPORT_COLOR_OPTIONS}
              value={colors}
              disabled={busy}
              onChange={(value) => setColors(value)}
            />
          </Field>
        )}
        <Field id="imageOptionsLabel" label="Options">
          <div class="checkbox-wrapper">
            <input
              type="checkbox"
              id="optimizeImage"
              name="optimizeImage"
              checked={optimizeImage}
              onChange={(event) => {
                ui.optimizeImage.value = event.currentTarget.checked;
              }}
            />
            <label for="optimizeImage">
              Reduce file size <span class="secondary">(slow)</span>
            </label>
          </div>
          <div class="checkbox-wrapper">
            <input
              type="checkbox"
              id="exportRawData"
              name="exportRawData"
              ref={exportRawDataRef}
            />
            <label for="exportRawData">
              Also export raw data{" "}
              <span class="secondary">(.npy in a .zip)</span>
            </label>
          </div>
        </Field>
        <SubmitOrCancel
          submitId="saveImageSubmit"
          cancelId="saveImageCancel"
          idleLabel="Save"
          busyLabel={busyLabel}
          busy={busy}
          onCancel={close}
        />
      </form>
    </Modal>
  );
}

/** Validates the animation modal's inputs into an `AnimationSpec`, or null
 * when any value is missing or out of range. */
function readAnimationSpec(fields: {
  kind: AnimationKind;
  colors: AnimationColors;
  quality: AnimationQuality;
  width: HTMLInputElement | null;
  height: HTMLInputElement | null;
  duration: HTMLInputElement | null;
  fps: HTMLInputElement | null;
}): AnimationSpec | null {
  const width = Number(fields.width?.value);
  const height = Number(fields.height?.value);
  const durationSeconds = Number(fields.duration?.value);
  const fps = Number(fields.fps?.value);

  const positive = (value: number) => Number.isFinite(value) && value > 0;
  if (
    !positive(width) ||
    !positive(height) ||
    !positive(durationSeconds) ||
    !positive(fps)
  ) {
    return null;
  }

  const { kind, colors, quality } = fields;
  return { kind, colors, quality, width, height, durationSeconds, fps };
}

function animationProgressLabel(progress: AnimationProgress): string {
  const percent = Math.round(progress.fraction * 100);
  if (progress.phase === "preparing") {
    return `Preparing (${percent}%)`;
  }
  if (progress.phase === "rendering") {
    return `Rendering ${progress.frame}/${progress.totalFrames} (${percent}%)`;
  }
  return `Encoding (${percent}%)`;
}

/** The zoom-animation modal (issue #13). The current view is the animation's
 * target; the user picks the direction (zoom in to / out of it), resolution,
 * duration, and frame rate. Generation runs on the shared worker pool with
 * per-frame progress on the submit button and mid-run cancellation via the
 * (kept-live) cancel button. */
export function AnimateModal(): JSX.Element {
  const { map, ui } = useApp();
  const open = ui.animateModalOpen.value;
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [kind, setKind] = useState<AnimationKind>("in");
  const widthRef = useRef<HTMLInputElement>(null);
  const heightRef = useRef<HTMLInputElement>(null);
  const durationRef = useRef<HTMLInputElement>(null);
  const fpsRef = useRef<HTMLInputElement>(null);
  const [colors, setColors] = useState<AnimationColors>("steady");
  const [quality, setQuality] = useState<AnimationQuality>("standard");
  // Only histogram coloring recolors each frame, so the choice only appears
  // with it on.
  const { coloringMethod, histogramColoring } = map.store.signals;
  const canChooseColors =
    coloringMethod.value === "standard" && histogramColoring.value > 0;

  useEffect(() => {
    if (!open) {
      return;
    }
    // Default to a modest 720p-ish preset: large enough to look good, small
    // enough to render in reasonable time.
    setKind("in");
    // Smaller still on touch devices, and held the same way up: every frame
    // is kept in memory until the video is encoded, and phones have less.
    const isTouch = isTouchPrimary();
    const isTall = isTouch && window.innerHeight > window.innerWidth;
    const [long, short] = isTouch ? ["960", "540"] : ["1280", "720"];
    if (widthRef.current) widthRef.current.value = isTall ? short : long;
    if (heightRef.current) heightRef.current.value = isTall ? long : short;
    if (durationRef.current) durationRef.current.value = isTouch ? "6" : "8";
    if (fpsRef.current) fpsRef.current.value = isTouch ? "24" : "30";
    setColors("steady");
    setQuality("standard");
  }, [open]);

  const cancelBusyTask = () => {
    setBusyLabel("Cancelling...");
    map.zoomAnimator.cancel();
  };

  const onCancel = () => {
    if (busy) {
      cancelBusyTask();
    } else {
      ui.animateModalOpen.value = false;
    }
  };

  const onSubmit = (event: Event) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const spec = readAnimationSpec({
      kind,
      colors,
      quality,
      width: widthRef.current,
      height: heightRef.current,
      duration: durationRef.current,
      fps: fpsRef.current,
    });
    if (!spec) {
      return;
    }

    setBusy(true);
    setBusyLabel("Preparing...");
    withScreenAwake(() =>
      map.zoomAnimator.generate(spec, (progress: AnimationProgress) => {
        setBusyLabel(animationProgressLabel(progress));
      }),
    )
      .catch((error: unknown) => {
        if (error instanceof AnimationCancelledError) {
          return;
        }
        alert("Error generating animation\n\n" + error);
        console.error(error);
      })
      .finally(() => {
        setBusy(false);
        setBusyLabel(null);
        ui.animateModalOpen.value = false;
      });
  };

  return (
    <Modal
      id="animateZoomModal"
      open={open}
      onCancel={(event) => {
        if (busy) {
          // The task is cancellable: Escape requests cancellation, but the
          // modal stays up showing progress until the run actually stops.
          event.preventDefault();
          cancelBusyTask();
        } else {
          ui.animateModalOpen.value = false;
        }
      }}
    >
      <form id="animateZoomForm" onSubmit={onSubmit}>
        <h2>Generate zoom animation</h2>
        <Field id="animateKindLabel" label="Direction">
          <SegmentedChoice
            name="animateKind"
            options={ANIMATION_KIND_OPTIONS}
            value={kind}
            disabled={busy}
            onChange={(value) => setKind(value)}
          />
        </Field>
        {canChooseColors && (
          <Field id="animateColorsLabel" label="Colors">
            <SegmentedChoice
              name="animateColors"
              options={ANIMATION_COLOR_OPTIONS}
              value={colors}
              disabled={busy}
              onChange={(value) => setColors(value)}
            />
          </Field>
        )}
        <Field id="animateQualityLabel" label="Quality">
          <SegmentedChoice
            name="animateQuality"
            options={ANIMATION_QUALITY_OPTIONS}
            value={quality}
            disabled={busy}
            onChange={(value) => setQuality(value)}
          />
        </Field>
        <Field id="animateSizeLabel" label="Size">
          <input
            type="number"
            required
            id="animateWidth"
            name="animateWidth"
            aria-label="Width in pixels"
            min="16"
            max="3840"
            ref={widthRef}
          />
          <span aria-hidden="true">×</span>
          <input
            type="number"
            required
            id="animateHeight"
            name="animateHeight"
            aria-label="Height in pixels"
            min="16"
            max="3840"
            ref={heightRef}
          />
          <span class="form-field-unit">px</span>
        </Field>
        <Field id="animateDurationLabel" label="Duration">
          <input
            type="number"
            required
            id="animateDuration"
            name="animateDuration"
            aria-label="Duration in seconds"
            min="1"
            max="60"
            step="0.5"
            ref={durationRef}
          />
          <span class="form-field-unit">seconds</span>
        </Field>
        <Field id="animateFpsLabel" label="Frame rate">
          <input
            type="number"
            required
            id="animateFps"
            name="animateFps"
            aria-label="Frame rate in frames per second"
            min="1"
            max="60"
            ref={fpsRef}
          />
          <span class="form-field-unit">fps</span>
        </Field>
        <p class="secondary" id="animateHint">
          Higher resolutions, longer durations, and deep zooms take much longer
          to render.
          <span class="touch-only">
            {" "}
            Large videos can also run a phone out of memory.
          </span>
        </p>
        <SubmitOrCancel
          submitId="animateZoomSubmit"
          cancelId="animateZoomCancel"
          idleLabel="Generate"
          busyLabel={busyLabel}
          busy={busy}
          cancelEnabledWhileBusy
          onCancel={onCancel}
        />
      </form>
    </Modal>
  );
}

/** Confirms a power change before applying it: the power picks a different
 * fractal, so the change discards the current position. Cancel-button
 * clicks and dismissals (Escape, backdrop) both count as declining; the
 * pending request signal resolves to null either way, which also restores
 * the power input to the config's still-current value. */
export function ChangePowerModal(): JSX.Element {
  const { map, ui } = useApp();
  const request = ui.changePowerRequest.value;

  const resolve = (confirmed: boolean) => {
    const pending = ui.changePowerRequest.peek();
    // Clear the request before applying so the dialog's own close (and any
    // "cancel" event it fires) can't re-trigger the outcome.
    ui.changePowerRequest.value = null;
    if (confirmed && pending) {
      applyNumberSetting(map, pending.spec, pending.value);
    }
  };

  return (
    <Modal
      id="changePowerModal"
      open={request !== null}
      onCancel={() => resolve(false)}
    >
      <form
        id="changePowerForm"
        onSubmit={(event) => {
          event.preventDefault();
          resolve(true);
        }}
      >
        <h2>Change power?</h2>
        <p>
          Changing the power renders a different fractal and resets the view to
          its starting position.
        </p>
        <div class="submit-or-cancel">
          <button
            type="button"
            id="changePowerCancel"
            class="button-quiet"
            onClick={() => resolve(false)}
          >
            Cancel
          </button>
          <button type="submit" id="changePowerSubmit" autofocus>
            Change
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Offers finished exports to the system's share sheet, or as downloads (see
 * fileDelivery.ts). Waits for the dialog that made them to close. */
export function FileReadyModal(): JSX.Element {
  const { ui } = useApp();
  const files = readyFiles.value;
  const open =
    files.length > 0 &&
    !ui.saveImageModalOpen.value &&
    !ui.animateModalOpen.value;

  const close = () => {
    readyFiles.value = [];
  };

  const share = async () => {
    // Some share sheets take one file at a time.
    const shareable = canShareFiles(files) ? files : files.slice(0, 1);
    if (!(await openShareSheet({ files: shareable }))) {
      alert("Sharing didn't work. Try downloading instead.");
    }
  };

  return (
    <Modal id="fileReadyModal" open={open} onCancel={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void share();
        }}
      >
        <h2>{files.length > 1 ? "Files ready" : "File ready"}</h2>
        <p>Share to save to your photos or send to an app, or download.</p>
        <div class="submit-or-cancel">
          <button
            type="button"
            id="fileReadyClose"
            class="button-quiet"
            onClick={close}
          >
            Close
          </button>
          <button
            type="button"
            id="fileReadyDownload"
            class="button-secondary"
            onClick={() => files.forEach((file) => saveAs(file, file.name))}
          >
            Download
          </button>
          <button type="submit" id="fileReadyShare">
            Share
          </button>
        </div>
      </form>
    </Modal>
  );
}
