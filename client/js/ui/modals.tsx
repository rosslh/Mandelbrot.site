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
import type { Signal } from "@preact/signals";
import type { ComponentChildren, JSX, RefObject } from "preact";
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
import { applyNumberSetting } from "../state/settingsController";
import { useApp } from "./AppContext";
import { useDialog } from "./hooks";
import { type ChoiceOption, Field, SegmentedChoice } from "./controls";
import { SaveImagePreview } from "./SaveImagePreview";
import type { ImageSize } from "./SaveImagePreview";

/** A dialog holding a form. While `busy`, resubmission is ignored and Escape
 * doesn't close it, though `onCancel` still hears of it. */
function Modal({
  id,
  title,
  open,
  busy = false,
  onSubmit,
  onCancel,
  children,
}: {
  id: string;
  title: string;
  open: boolean;
  busy?: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  children: ComponentChildren;
}): JSX.Element {
  const ref = useDialog(open);

  return (
    <dialog
      id={`${id}Modal`}
      class="overlay form-modal"
      ref={ref}
      onCancel={(event) => {
        if (busy) {
          event.preventDefault();
        }
        onCancel();
      }}
    >
      <form
        id={`${id}Form`}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) {
            onSubmit();
          }
        }}
      >
        <h2>{title}</h2>
        {children}
      </form>
    </dialog>
  );
}

type BusyTask = ReturnType<typeof useBusyTask>;

/** Runs a modal's task, closing the modal once it finishes. `label` reports
 * its progress. */
function useBusyTask(open: Signal<boolean>, errorTitle: string) {
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("");

  const run = (initialLabel: string, task: () => Promise<void>) => {
    setBusy(true);
    setLabel(initialLabel);
    withScreenAwake(task)
      .catch((error: unknown) => {
        if (error instanceof AnimationCancelledError) {
          return;
        }
        alert(`${errorTitle}\n\n${error}`);
        console.error(error);
      })
      .finally(() => {
        setBusy(false);
        open.value = false;
      });
  };

  return { busy, label, setLabel, run };
}

/** The shared submit/cancel button pair, with the busy label and disabled
 * states. `cancelEnabledWhileBusy` marks a cancellable task. */
function SubmitOrCancel({
  id,
  label,
  task,
  cancelEnabledWhileBusy = false,
  autofocus,
  onCancel,
}: {
  id: string;
  label: string;
  task?: BusyTask;
  cancelEnabledWhileBusy?: boolean;
  autofocus?: boolean;
  onCancel: () => void;
}): JSX.Element {
  const busy = task?.busy ?? false;
  return (
    <div class="submit-or-cancel">
      <button
        type="button"
        id={`${id}Cancel`}
        class="button-quiet"
        disabled={busy && !cancelEnabledWhileBusy}
        onClick={onCancel}
      >
        Cancel
      </button>
      <button
        type="submit"
        id={`${id}Submit`}
        disabled={busy}
        autofocus={autofocus}
      >
        {busy ? task?.label : label}
      </button>
    </div>
  );
}

function NumberInput({
  id,
  label,
  inputRef,
  ...rest
}: {
  id: string;
  label: string;
  inputRef: RefObject<HTMLInputElement>;
  min: string;
  max?: string;
  step?: string;
  onInput?: () => void;
}): JSX.Element {
  return (
    <input
      type="number"
      required
      id={id}
      name={id}
      aria-label={label}
      ref={inputRef}
      {...rest}
    />
  );
}

/** Width and height fields, with ids that start with `id`. */
function SizeField({
  id,
  widthRef,
  heightRef,
  ...rest
}: {
  id: string;
  widthRef: RefObject<HTMLInputElement>;
  heightRef: RefObject<HTMLInputElement>;
  min: string;
  max?: string;
  onInput?: () => void;
}): JSX.Element {
  return (
    <Field id={`${id}SizeLabel`} label="Size">
      <NumberInput
        id={`${id}Width`}
        label="Width in pixels"
        inputRef={widthRef}
        {...rest}
      />
      <span aria-hidden="true">×</span>
      <NumberInput
        id={`${id}Height`}
        label="Height in pixels"
        inputRef={heightRef}
        {...rest}
      />
      <span class="form-field-unit">px</span>
    </Field>
  );
}

function setValue(ref: RefObject<HTMLInputElement>, value: number) {
  if (ref.current) {
    ref.current.value = String(value);
  }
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
  const task = useBusyTask(ui.saveImageModalOpen, "Error saving image");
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
    setValue(widthRef, defaultSize.width);
    setValue(heightRef, defaultSize.height);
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
    if (!task.busy) {
      ui.saveImageModalOpen.value = false;
    }
  };

  const onSubmit = () => {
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

    const shouldOptimize = ui.optimizeImage.peek();
    const shouldExportRawData = exportRawDataRef.current?.checked ?? false;

    task.run("Generating...", async () => {
      await map.imageSaver.saveVisibleImage(
        width,
        height,
        shouldOptimize,
        colors,
        shouldOptimize ? () => task.setLabel("Optimizing...") : undefined,
      );
      if (shouldExportRawData) {
        task.setLabel("Exporting data...");
        await map.imageSaver.saveVisibleData(width, height);
      }
    });
  };

  return (
    <Modal
      id="saveImage"
      title="Save image"
      open={open}
      busy={task.busy}
      onSubmit={onSubmit}
      onCancel={close}
    >
      {open && previewSize && (
        <SaveImagePreview size={previewSize} colors={colors} />
      )}
      <SizeField
        id="image"
        min="1"
        widthRef={widthRef}
        heightRef={heightRef}
        onInput={onSizeInput}
      />
      {canFitColors && (
        <Field id="imageColorsLabel" label="Colors">
          <SegmentedChoice
            name="imageColors"
            options={EXPORT_COLOR_OPTIONS}
            value={colors}
            disabled={task.busy}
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
            Also export raw data <span class="secondary">(.npy in a .zip)</span>
          </label>
        </div>
      </Field>
      <SubmitOrCancel
        id="saveImage"
        label="Save"
        task={task}
        onCancel={close}
      />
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
  const task = useBusyTask(ui.animateModalOpen, "Error generating animation");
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
    // Smaller still on touch devices, and held the same way up: every frame
    // is kept in memory until the video is encoded, and phones have less.
    const isTouch = isTouchPrimary();
    const isTall = isTouch && window.innerHeight > window.innerWidth;
    const [long, short] = isTouch ? [960, 540] : [1280, 720];
    setValue(widthRef, isTall ? short : long);
    setValue(heightRef, isTall ? long : short);
    setValue(durationRef, isTouch ? 6 : 8);
    setValue(fpsRef, isTouch ? 24 : 30);
    setColors("steady");
  }, [open]);

  // The task is cancellable, but the modal stays up showing progress until the
  // run actually stops.
  const onCancel = () => {
    if (task.busy) {
      task.setLabel("Cancelling...");
      map.zoomAnimator.cancel();
    } else {
      ui.animateModalOpen.value = false;
    }
  };

  const onSubmit = () => {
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

    task.run("Preparing...", () =>
      map.zoomAnimator.generate(spec, (progress) =>
        task.setLabel(animationProgressLabel(progress)),
      ),
    );
  };

  return (
    <Modal
      id="animateZoom"
      title="Generate zoom animation"
      open={open}
      busy={task.busy}
      onSubmit={onSubmit}
      onCancel={onCancel}
    >
      <Field id="animateKindLabel" label="Direction">
        <SegmentedChoice
          name="animateKind"
          options={ANIMATION_KIND_OPTIONS}
          value={kind}
          disabled={task.busy}
          onChange={(value) => setKind(value)}
        />
      </Field>
      {canChooseColors && (
        <Field id="animateColorsLabel" label="Colors">
          <SegmentedChoice
            name="animateColors"
            options={ANIMATION_COLOR_OPTIONS}
            value={colors}
            disabled={task.busy}
            onChange={(value) => setColors(value)}
          />
        </Field>
      )}
      <SizeField
        id="animate"
        min="16"
        max="3840"
        widthRef={widthRef}
        heightRef={heightRef}
      />
      <Field id="animateDurationLabel" label="Duration">
        <NumberInput
          id="animateDuration"
          label="Duration in seconds"
          min="1"
          max="60"
          step="0.5"
          inputRef={durationRef}
        />
        <span class="form-field-unit">seconds</span>
      </Field>
      <Field id="animateFpsLabel" label="Frame rate">
        <NumberInput
          id="animateFps"
          label="Frame rate in frames per second"
          min="1"
          max="60"
          inputRef={fpsRef}
        />
        <span class="form-field-unit">fps</span>
      </Field>
      <p class="secondary" id="animateHint">
        Higher resolutions, longer durations, and deep zooms take much longer to
        render.
        <span class="touch-only">
          {" "}
          Large videos can also run a phone out of memory.
        </span>
      </p>
      <SubmitOrCancel
        id="animateZoom"
        label="Generate"
        task={task}
        cancelEnabledWhileBusy
        onCancel={onCancel}
      />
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
      id="changePower"
      title="Change power?"
      open={request !== null}
      onSubmit={() => resolve(true)}
      onCancel={() => resolve(false)}
    >
      <p>
        Changing the power renders a different fractal and resets the view to
        its starting position.
      </p>
      <SubmitOrCancel
        id="changePower"
        label="Change"
        autofocus
        onCancel={() => resolve(false)}
      />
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
    <Modal
      id="fileReady"
      title={files.length > 1 ? "Files ready" : "File ready"}
      open={open}
      onSubmit={() => void share()}
      onCancel={close}
    >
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
    </Modal>
  );
}
