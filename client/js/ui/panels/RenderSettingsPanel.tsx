import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  CheckboxSpec,
  NumberSpec,
  isSupersampled,
  SelectSpec,
  supersamplingFactorForSetting,
} from "../../config";
import {
  adjustIterations,
  commitSelectSetting,
  resetSpec,
  settingSpec,
} from "../../state/settingsController";
import { displayDensity } from "../../state/displayDensity";
import { isGpuAvailable } from "../../state/gpuPreference";
import { tierLegendEntries } from "../../tierOverlay";
import { useApp } from "../AppContext";
import { SettingCheckbox, SettingNumberInput, SettingSelect } from "../inputs";
import { HelpLabel, Panel, ResetButton } from "./Panel";

// The full set of supersampling rungs; visibility, order and labels are
// derived per devicePixelRatio below.
const SUPERSAMPLING_VALUES = [
  "layout-quarter",
  "layout-half",
  "layout",
  "native",
  "2",
  "4",
];

type ResolutionOption = { value: string; label: string };
type ResolutionGroup = { label: string; options: ResolutionOption[] };

/** Presents the supersampling options as resolved multiples of the tile's
 * layout size, grouped by how they compare to the display's resolution and
 * tagging the one that matches it pixel-for-pixel as native (the closed
 * select doesn't show the group). Empty groups are dropped. Rungs above
 * native are multiples of it (so downscales stay a whole number of samples
 * per device pixel); those up to 1× are fixed. Only the labels, grouping,
 * order and visibility are derived here: rungs duplicating another (as
 * capped multiples do) are withheld. */
function resolutionGroups(selected: string): ResolutionGroup[] {
  const nativeFactor = supersamplingFactorForSetting("native");
  const shown: { value: string; factor: number }[] = [];
  // The selected rung goes first, so rungs that resolve to the same factor
  // are the ones withheld.
  for (const value of new Set([selected, ...SUPERSAMPLING_VALUES])) {
    const factor = supersamplingFactorForSetting(value);
    const isDuplicate = shown.some((entry) => entry.factor === factor);
    if (!isDuplicate) {
      shown.push({ value, factor });
    }
  }
  // Where the layout size falls among the native multiples depends on the ratio.
  shown.sort((a, b) => a.factor - b.factor);
  const optionsWhere = (
    matches: (factor: number) => boolean,
    suffix = "",
  ): ResolutionOption[] =>
    shown
      .filter(({ factor }) => matches(factor))
      .map(({ value, factor }) => ({
        value,
        label: `${Math.round(factor * 100) / 100}×${suffix}`,
      }));
  return [
    {
      label: "Below native (faster)",
      options: optionsWhere((factor) => factor < nativeFactor),
    },
    {
      label: "Native",
      options: optionsWhere((factor) => factor === nativeFactor, " (native)"),
    },
    {
      label: "Supersampled (smoother)",
      options: optionsWhere((factor) => factor > nativeFactor),
    },
  ].filter(({ options }) => options.length > 0);
}

/** The resolution select (the supersampling setting), re-derived whenever
 * the devicePixelRatio changes (browser zoom, monitor moves). */
function ResolutionSelect(): JSX.Element {
  const { map } = useApp();
  const spec = settingSpec<SelectSpec>("supersampling");
  void displayDensity().value;
  const selected = String(map.store.signals.supersampling.value);

  return (
    <select
      id="supersampling"
      name="supersampling"
      required
      value={selected}
      onChange={(event) =>
        commitSelectSetting(map, spec, event.currentTarget.value)
      }
    >
      {resolutionGroups(selected).map(({ label: groupLabel, options }) => (
        <optgroup key={groupLabel} label={groupLabel}>
          {options.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** The smooth upscaling checkbox, hidden for supersampled resolutions,
 * which are always blended. */
function UpscalingSetting(): JSX.Element | null {
  const { map } = useApp();
  void displayDensity().value;

  if (isSupersampled(map.store.signals.supersampling.value)) {
    return null;
  }

  return (
    <div class="checkbox-wrapper">
      <SettingCheckbox spec={settingSpec<CheckboxSpec>("smoothUpscaling")} />
      <HelpLabel
        for="smoothUpscaling"
        help="Blend between pixels when the image is scaled up: while zooming, and all the time below native resolution. When off, each pixel is a solid block."
      >
        Smooth upscaling
      </HelpLabel>
    </div>
  );
}

/** The renderer setting, with what it is doing about the current view (see
 * MandelbrotMap.updateRendererStatus). Shown only where the GPU is usable. */
function RendererSetting(): JSX.Element | null {
  const { map } = useApp();
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    void isGpuAvailable().then(setAvailable);
  }, []);

  if (!available) {
    return null;
  }

  return (
    <div>
      <div class="input-wrapper">
        <HelpLabel
          for="renderer"
          help="Auto uses the GPU for deep zooms, where it is much faster. Either way, the CPU draws what the GPU can't."
        >
          Renderer
        </HelpLabel>
        <SettingSelect spec={settingSpec<SelectSpec>("renderer")}>
          <option value="auto">Auto</option>
          <option value="cpu">CPU</option>
          <option value="gpu">GPU</option>
        </SettingSelect>
      </div>
      <div class="secondary" role="status">
        {map.rendererStatusSignal.value}
      </div>
    </div>
  );
}

/** The precision-tier legend, shown only while the tier overlay is enabled,
 * so the tinted borders/badges on the tiles have a key. */
function TierLegend(): JSX.Element {
  const { map } = useApp();
  const visible = Boolean(map.store.signals.showTierOverlay.value);

  return (
    <ul id="tierLegend" class="tier-legend" hidden={!visible}>
      {tierLegendEntries().map(({ label, color }) => (
        <li key={label}>
          <span class="tier-legend-swatch" style={{ backgroundColor: color }} />
          <span>{label}</span>
        </li>
      ))}
    </ul>
  );
}

export function RenderSettingsPanel(): JSX.Element {
  const { map } = useApp();
  const maxIterationsSpec = settingSpec<NumberSpec>("maxIterations");
  const powerSpec = settingSpec<NumberSpec>("power");
  // The precision-tier overlay is a rendering diagnostic; only expose its
  // control in dev builds. The config default is off and the setting has no
  // share-URL parameter, so omitting the checkbox removes the feature.
  const showTierOverlayControl = process.env.NODE_ENV !== "production";

  return (
    <Panel
      id="renderSettings"
      summary={
        <>
          <span>Render settings</span>
          <ResetButton
            spec={resetSpec("resetRender")}
            title="Reset render settings"
          />
        </>
      }
    >
      <div class="input-wrapper align-start">
        <label for="maxIterations" class="label-with-subtitle">
          <span>Max iterations</span>
          <span class="secondary">Detail level</span>
        </label>
        <div class="input-stack">
          <SettingNumberInput spec={maxIterationsSpec} />
          <button
            type="button"
            id="maxIterationsMul2"
            class="button-secondary"
            onClick={() => adjustIterations(map, 2)}
          >
            ×2
          </button>
          <button
            type="button"
            id="maxIterationsDiv2"
            class="button-secondary"
            onClick={() => adjustIterations(map, 0.5)}
          >
            ÷2
          </button>
        </div>
      </div>
      <div class="input-wrapper">
        <label for="power" class="label-with-subtitle">
          <span>Power</span>
          <span class="secondary">Multibrot order</span>
        </label>
        <SettingNumberInput spec={powerSpec} />
      </div>
      <div class="input-wrapper">
        <HelpLabel
          for="supersampling"
          help="Tile render resolution, as a multiple of the tile's on-screen size. 1× renders at exactly that size; lower options render faster but show less detail; the option marked native matches the display pixel-for-pixel; supersampled options render beyond native resolution and downscale, anti-aliasing the image at a cost that grows with the square of the factor."
        >
          Resolution
        </HelpLabel>
        <ResolutionSelect />
      </div>
      <UpscalingSetting />
      <RendererSetting />
      {showTierOverlayControl && (
        <div class="checkbox-wrapper">
          <SettingCheckbox
            spec={settingSpec<CheckboxSpec>("showTierOverlay")}
          />
          <HelpLabel
            for="showTierOverlay"
            help="Tint each tile by the numeric precision path (direct f64, perturbation, or hybrid float-exp) the renderer picked for it."
          >
            Precision overlay <span class="secondary">(Diagnostic)</span>
          </HelpLabel>
        </div>
      )}
      <TierLegend />
    </Panel>
  );
}
