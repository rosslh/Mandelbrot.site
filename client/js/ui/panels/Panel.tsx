import type { ComponentChildren, JSX } from "preact";
import { useState } from "preact/hooks";
import { useApp } from "../AppContext";
import { InfoIcon } from "../icons";
import { PANEL_DEFAULT_OPEN } from "../../state/uiState";
import {
  isResetVisible,
  resetPanel,
  type ResetSpec,
} from "../../state/settingsController";

/** A sidebar <details> panel. The open/closed state lives in uiState
 * (persisted under the panel's id, the same localStorage shape the old
 * sidebar used); the native toggle event writes it back, so keyboard and
 * find-in-page toggles persist too. */
export function Panel({
  id,
  summary,
  children,
}: {
  id: string;
  summary: ComponentChildren;
  children: ComponentChildren;
}): JSX.Element {
  const { ui } = useApp();
  const open = ui.detailsOpen.value[id] ?? PANEL_DEFAULT_OPEN[id] ?? true;

  return (
    <details
      id={id}
      open={open}
      onToggle={(event) => ui.setPanelOpen(id, event.currentTarget.open)}
    >
      <summary>{summary}</summary>
      <div class="details-content">{children}</div>
    </details>
  );
}

/** A setting's label. Its explanation is a tooltip, or, where nothing can
 * hover, opens beneath the setting from a button beside the label. */
export function HelpLabel({
  for: htmlFor,
  help,
  children,
}: {
  for: string;
  help: string;
  children: ComponentChildren;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const helpId = `${htmlFor}Help`;

  return (
    <>
      <span class="label-with-help">
        <label for={htmlFor} title={help}>
          {children}
        </label>
        <button
          type="button"
          class="icon-button help-button"
          aria-label="Explain this setting"
          aria-expanded={open}
          aria-controls={helpId}
          onClick={() => setOpen(!open)}
        >
          <InfoIcon />
        </button>
      </span>
      {open && (
        <p id={helpId} class="help-text secondary touch-only">
          {help}
        </p>
      )}
    </>
  );
}

/** A panel summary's reset button, shown only while the panel's settings
 * have diverged from the initial config (derived from the settings signals,
 * so engine-side writes like a view move update it too). */
export function ResetButton({
  spec,
  title,
}: {
  spec: ResetSpec;
  title: string;
}): JSX.Element {
  const { map } = useApp();
  const visible = isResetVisible(map, spec);

  return (
    <button
      type="button"
      class={`icon-button reset-button${visible ? " visible" : ""}`}
      id={spec.buttonId}
      title={title}
      onClick={() => resetPanel(map, spec)}
    >
      ↺
    </button>
  );
}
