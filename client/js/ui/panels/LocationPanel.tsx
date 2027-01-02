import type { JSX } from "preact";
import { describeZoomScale } from "../../zoomScale";
import { useApp } from "../AppContext";
import { SettingTextInput } from "../inputs";
import { Panel } from "./Panel";

// The details id keeps its historical coordinates name: the open/closed
// persistence is keyed by it, and the input ids (re, im, zoom) match the
// config schema keys.
export function LocationPanel(): JSX.Element {
  const { map } = useApp();
  const description = describeZoomScale(map.store.signals.zoom.value);

  return (
    <Panel id="coordinates" title="Location" reset="resetLocation">
      <div class="input-wrapper">
        <label for="re">Center (Re)</label>
        <SettingTextInput setting="re" />
      </div>
      <div class="input-wrapper">
        <label for="im">Center (Im)</label>
        <SettingTextInput setting="im" />
      </div>
      <div class="input-wrapper">
        <label for="zoom">Magnification</label>
        <SettingTextInput setting="zoom" />
      </div>
      <p class="secondary" id="zoomScaleCaption" hidden={description === null}>
        {description ?? ""}
      </p>
    </Panel>
  );
}
