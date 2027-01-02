// Schema-driven setting inputs. Each binds its config signal through
// useSyncedInput (or a controlled prop for instant controls) and commits
// through the settings controller, which routes the change to the cheapest
// visual effect. Ids and names match the setting keys, as the HTML always
// did, so the stylesheet and <label for> wiring keep working unchanged.

import type { ComponentChildren, JSX } from "preact";
import { useSignalEffect } from "@preact/signals";
import type {
  CheckboxSpec,
  CoordinateSpec,
  MagnificationSpec,
  NumberSpec,
  SelectNumberSpec,
  SelectSpec,
  SliderSpec,
} from "../config";
import { formatMagnification } from "../magnification";
import {
  applyNumberSetting,
  commitCheckboxSetting,
  commitCoordinateSetting,
  commitMagnificationSetting,
  commitSelectSetting,
  commitSliderSetting,
  parseNumberValue,
  settingSpec,
} from "../state/settingsController";
import { useApp } from "./AppContext";
import { useSyncedInput } from "./hooks";

// Debounce for typed inputs (numbers, coordinates, magnification): long
// enough to let the user finish typing before a re-render fires.
const TYPED_INPUT_DEBOUNCE_MS = 1000;
const SLIDER_DEBOUNCE_MS = 300;

// Coordinates can be negative and magnifications can have an exponent, and the
// iPhone's numeric keypads have neither a minus sign nor an "e".
const FREE_TEXT_NUMBER = {
  inputMode: "text",
  autocomplete: "off",
  autocapitalize: "off",
  autocorrect: "off",
  spellcheck: false,
} as const;

type InputExtras = Omit<
  JSX.IntrinsicElements["input"],
  "id" | "name" | "type" | "value" | "onInput" | "onChange" | "checked"
>;

export function SettingNumberInput({
  setting,
  ...rest
}: { setting: NumberSpec["key"] } & InputExtras): JSX.Element {
  const { map, ui } = useApp();
  const spec = settingSpec<NumberSpec>(setting);

  const { ref, onInput } = useSyncedInput({
    display: () => String(map.store.signals[spec.key].value),
    commit: (raw) => {
      const value = parseNumberValue(map, spec, raw);
      // Settings that reset the view (the power) discard the current
      // position, so confirm the change before applying it; the input keeps
      // the typed value while the confirmation is open.
      if (spec.resetView && value !== map.config[spec.key]) {
        ui.changePowerRequest.value = { spec, value };
        return false;
      }
      applyNumberSetting(map, spec, value);
    },
    debounceMs: TYPED_INPUT_DEBOUNCE_MS,
  });

  // A cancelled confirmation leaves the config untouched (no signal
  // notification), so restore the input to the still-current value once the
  // request resolves either way.
  useSignalEffect(() => {
    if (!spec.resetView) {
      return;
    }
    if (ui.changePowerRequest.value === null && ref.current) {
      ref.current.value = String(map.store.signals[spec.key].peek());
    }
  });

  return (
    <input
      type="number"
      inputMode="numeric"
      required
      id={setting}
      name={setting}
      ref={ref}
      onInput={onInput}
      {...rest}
    />
  );
}

/** A setting typed as text, because it needs more than a number field holds:
 * a coordinate, or the magnification, which is stored as the effective zoom
 * level it snaps to. */
export function SettingTextInput({
  setting,
}: {
  setting: (CoordinateSpec | MagnificationSpec)["key"];
}): JSX.Element {
  const { map } = useApp();
  const spec = settingSpec<CoordinateSpec | MagnificationSpec>(setting);

  const { ref, onInput } = useSyncedInput({
    display: () =>
      spec.control === "magnification"
        ? formatMagnification(map.store.signals.zoom.value)
        : map.store.signals[spec.key].value,
    commit: (raw) =>
      spec.control === "magnification"
        ? commitMagnificationSetting(map, spec, raw)
        : commitCoordinateSetting(map, spec, raw),
    debounceMs: TYPED_INPUT_DEBOUNCE_MS,
  });

  return (
    <input
      type="text"
      {...FREE_TEXT_NUMBER}
      required
      id={setting}
      name={setting}
      ref={ref}
      onInput={onInput}
    />
  );
}

/** A labeled slider. */
export function SettingSlider({
  setting,
  label,
  hidden,
  ...rest
}: { setting: SliderSpec["key"]; label: string } & InputExtras): JSX.Element {
  const { map } = useApp();
  const spec = settingSpec<SliderSpec>(setting);

  const { ref, onInput } = useSyncedInput({
    display: () => String(map.store.signals[spec.key].value),
    commit: (raw) => commitSliderSetting(map, spec, Number.parseFloat(raw)),
    debounceMs: SLIDER_DEBOUNCE_MS,
  });

  return (
    <div class="input-wrapper" hidden={hidden}>
      <label for={setting}>{label}</label>
      <input
        type="range"
        id={setting}
        name={setting}
        ref={ref}
        onInput={onInput}
        {...rest}
      />
    </div>
  );
}

type SelectExtras = Omit<
  JSX.IntrinsicElements["select"],
  "id" | "name" | "value" | "onChange"
>;

export function SettingSelect({
  setting,
  children,
  ...rest
}: {
  setting: (SelectSpec | SelectNumberSpec)["key"];
  children: ComponentChildren;
} & SelectExtras): JSX.Element {
  const { map } = useApp();
  const spec = settingSpec<SelectSpec | SelectNumberSpec>(setting);
  const value = String(map.store.signals[spec.key].value);

  return (
    <select
      id={setting}
      name={setting}
      value={value}
      onChange={(event) =>
        commitSelectSetting(map, spec, event.currentTarget.value)
      }
      {...rest}
    >
      {children}
    </select>
  );
}

/** A labeled checkbox. */
export function SettingCheckbox({
  setting,
  label,
  hidden,
}: {
  setting: CheckboxSpec["key"];
  label: ComponentChildren;
  hidden?: boolean;
}): JSX.Element {
  const { map } = useApp();
  const spec = settingSpec<CheckboxSpec>(setting);
  const checked = Boolean(map.store.signals[setting].value);

  return (
    <div class="checkbox-wrapper" hidden={hidden}>
      <input
        type="checkbox"
        id={setting}
        name={setting}
        checked={checked}
        onChange={(event) =>
          commitCheckboxSetting(map, spec, event.currentTarget.checked)
        }
      />
      <label for={setting}>{label}</label>
    </div>
  );
}
