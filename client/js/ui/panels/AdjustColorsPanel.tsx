import type { JSX } from "preact";
import { SettingSelect, SettingSlider } from "../inputs";
import { Panel } from "./Panel";

export function AdjustColorsPanel(): JSX.Element {
  return (
    <Panel id="adjustColors" title="Adjust colors" reset="resetAdjustColors">
      <datalist id="defaultSliderPosition">
        <option value="0"></option>
      </datalist>
      <SettingSlider
        label="Hue"
        setting="shiftHueAmount"
        min="-180"
        max="180"
        list="defaultSliderPosition"
      />
      <SettingSlider
        label="Saturation"
        setting="saturateAmount"
        min="-1"
        max="1"
        step="0.01"
        list="defaultSliderPosition"
      />
      <SettingSlider
        label="Lightness"
        setting="lightenAmount"
        min="-1"
        max="1"
        step="0.01"
        list="defaultSliderPosition"
      />
      <div class="input-wrapper">
        <label for="colorSpace">Color space</label>
        <SettingSelect setting="colorSpace" required>
          <option value="0">HSL</option>
          <option value="1">HSLuv</option>
          <option value="2">LCh</option>
          <option value="3">Okhsl</option>
        </SettingSelect>
      </div>
    </Panel>
  );
}
