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
    const scale = 2 * (window.devicePixelRatio || 1);
    if (widthRef.current) {
      widthRef.current.value = String(Math.ceil(window.screen.width * scale));
    }
    if (heightRef.current) {
      heightRef.current.value = String(Math.ceil(window.screen.height * scale));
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

    void logEvent(map, "imageSave");

    setBusy(true);
    setBusyLabel("Generating...");
    const shouldOptimize = ui.optimizeImage.peek();
    const shouldExportRawData = exportRawDataRef.current?.checked ?? false;

    map.imageSaver
      .saveVisibleImage(
        width,
        height,
        shouldOptimize,
        colors,
        shouldOptimize ? () => setBusyLabel("Optimizing...") : undefined,
      )
      .then(() => {
        if (!shouldExportRawData) {
          return;
        }
        setBusyLabel("Exporting data...");
        return map.imageSaver.saveVisibleData(width, height);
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

  const { kind, colors } = fields;
  return { kind, colors, width, height, durationSeconds, fps };
}

function animationProgressLabel(progress: AnimationProgress): string {
  const percent = Math.round(progress.fraction * 100);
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
    if (widthRef.current) widthRef.current.value = "1280";
    if (heightRef.current) heightRef.current.value = "720";
    if (durationRef.current) durationRef.current.value = "8";
    if (fpsRef.current) fpsRef.current.value = "30";
    setColors("steady");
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
    map.zoomAnimator
      .generate(spec, (progress: AnimationProgress) => {
        setBusyLabel(animationProgressLabel(progress));
      })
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
            max="2160"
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
