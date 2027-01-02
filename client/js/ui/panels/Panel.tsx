import type { ComponentChildren, JSX } from "preact";
import { useApp } from "../AppContext";
import { IconButton } from "../controls";
import { PANEL_DEFAULT_OPEN } from "../../state/uiState";
import {
  isResetVisible,
  RESET_SPECS,
  resetPanel,
  type ResetSpec,
} from "../../state/settingsController";

/** A sidebar <details> panel, with a reset button if `reset` names one. The open/closed state lives in uiState
 * (persisted under the panel's id, the same localStorage shape the old
 * sidebar used); the native toggle event writes it back, so keyboard and
 * find-in-page toggles persist too. */
export function Panel({
  id,
  title,
  reset,
  children,
}: {
  id: string;
  title: ComponentChildren;
  reset?: keyof typeof RESET_SPECS;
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
      <summary>
        {typeof title === "string" ? <span>{title}</span> : title}
        {reset && <ResetButton id={reset} />}
      </summary>
      <div class="details-content">{children}</div>
    </details>
  );
}

/** A panel summary's reset button, shown only while the panel's settings
 * have diverged from the initial config (derived from the settings signals,
 * so engine-side writes like a view move update it too). */
function ResetButton({ id }: { id: keyof typeof RESET_SPECS }): JSX.Element {
  const { map } = useApp();
  const spec: ResetSpec = RESET_SPECS[id];
  const visible = isResetVisible(map, spec);

  return (
    <IconButton
      class={`reset-button${visible ? " visible" : ""}`}
      id={id}
      title={spec.title}
      onClick={() => resetPanel(map, spec)}
    >
      ↺
    </IconButton>
  );
}
