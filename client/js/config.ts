// Single source of truth for the app's settings: their types, defaults,
// share-URL parameters, sidebar inputs, and how a change takes effect.
// Input binding (the ui/inputs components over the settings signals),
// share-URL serialization and parsing, and reset handling are all derived
// from the schema below, so adding a setting is one schema entry plus its
// input component — not a hand-edit of each of those code paths.

import type { ColoringOptions } from "./protocol";
import { isValidDecimalCoordinate } from "./decimalCoordinate";

export type MandelbrotConfig = {
  // Unless a field's comment says otherwise, it is a plain setting: written
  // only by the user (via its sidebar input or a share URL) and read by
  // everything else.
  maxIterations: number;
  power: number;
  palette: string;
  // How many times the palette repeats across the palette range; cyclical
  // palettes wrap, others boomerang (alternate direction) to stay seamless.
  colorDensity: number;
  // Slides the palette along the range, as a 0–100 slider spanning one
  // palette length. With a color density of two or more (or a cyclical
  // palette)
  // the band pattern phase-shifts and glides seamlessly; a single pass has
  // no whole pattern to slide, so it rotates instead (modulo 1), keeping
  // every color in use at the cost of a seam where the palette's ends meet
  // — the honest trade, since the seamless alternative would truncate part
  // of the palette. Like colorDensity it applies in every coloring method.
  paletteOffset: number;
  lightenAmount: number;
  saturateAmount: number;
  shiftHueAmount: number;
  colorSpace: number;
  reverseColors: boolean;
  // Tile render resolution: "layout" (the tile's CSS layout size, upscaled
  // on high-density displays), "layout-half"/"layout-quarter" (fractions of
  // that, for speed), "native" (the display's devicePixelRatio,
  // pixel-for-pixel), or "2"/"4" (multiples of native, downscaled by the
  // browser for anti-aliasing). See supersamplingFactor for how the values
  // resolve.
  supersampling: string;
  // Whether tiles are blended when the browser scales them up, rather than
  // shown as blocks of solid color: always below native resolution, and only
  // during zooms at native. Supersampled tiles are always blended (see
  // isSupersampled).
  smoothUpscaling: boolean;
  // Who draws the tiles: "cpu", "gpu" (every tile it can draw) or "auto" (the
  // GPU only where it is much faster, at deep zooms). See
  // MandelbrotMap.drawsOnGpu. A preference, not a status: zooming never
  // changes it. Written by the user, and set to "cpu" when the GPU stops
  // responding (MandelbrotMap.handleGpuStopped). Saved on the device (see
  // gpuPreference.ts).
  renderer: string;
  // Diagnostics: tint each tile by the precision tier (direct f64 /
  // perturbation f64 / hybrid float-exp) that rendered it (issue #50).
  showTierOverlay: boolean;
  smoothColoring: boolean;
  // What each pixel's color encodes — one of COLORING_METHODS:
  // - "standard": escape time (the classic coloring).
  // - "distanceEstimate" (issue #46): distance to the set boundary, for
  //   crisp boundary images.
  // - "atomDomain" (issue #45): the detected period of the pixel's atom
  //   domain (the iteration index of the orbit's nearest approach to the
  //   origin) on a categorical palette, visualizing where the set's
  //   components of each period live.
  // The non-standard methods render at every depth (direct f64 kernels for
  // shallow tiles, perturbation kernels for deep ones — issue #53). They fix
  // the palette domain, ignoring the palette range.
  coloringMethod: string;
  // How the palette is distributed inside the palette window, as a 0–100
  // slider blending between the two classic mappings:
  // - 0 ("Linear"): colors spread evenly across the iteration range.
  // - 100 ("Histogram"): histogram coloring — the fractal-renderer name for
  //   histogram equalization (image editors call it "Equalize"). The
  //   normalized position is remapped through a CDF of the visible
  //   escape-value distribution, so each palette color covers roughly equal
  //   visible pixel mass (and color cycles become mass-uniform).
  // Intermediate values interpolate the two (the equalization table is
  // blended toward the identity; see palette_cdf in Rust). Defaults
  // to 0 — the app's historical linear behavior. The window itself
  // (paletteMinIter/paletteMaxIter) keeps its meaning at every strength:
  // values below the min clamp to the palette start, above the max to the
  // palette end.
  histogramColoring: number;
  // The palette window. Dual-authored: under paletteAutoFit these hold
  // viewport-fitted state — rewritten on every settled view, and reset to a
  // provisional ceiling when the iteration cap changes — while in manual
  // mode they are the user's, written by the histogram bound markers. See
  // the derivation policy at standaloneColoring for how surfaces that render
  // outside the viewport treat them.
  paletteMinIter: number;
  paletteMaxIter: number;
  // When enabled the palette range fits itself to the on-screen tiles and
  // the min/max inputs become read-only displays; when disabled they are
  // the user's to edit. Dragging a histogram marker flips this to manual.
  paletteAutoFit: boolean;

  // View state mirrored into the config: navigation rewrites these on every
  // settled move (see MandelbrotMap.publishViewState), so they describe the
  // live view, not a user-entered value. Coordinates are decimal strings
  // because deep zooms exceed f64 precision.
  re: string;
  im: string;
  zoom: number;
};

export const defaultConfig: MandelbrotConfig = {
  maxIterations: 200,
  power: 2,
  palette: "turbo",
  colorDensity: 1,
  paletteOffset: 0,
  lightenAmount: 0,
  saturateAmount: 0,
  shiftHueAmount: 0,
  colorSpace: 2,
  reverseColors: false,
  supersampling: "layout",
  smoothUpscaling: false,
  renderer: "auto",
  showTierOverlay: false,
  smoothColoring: true,
  coloringMethod: "standard",
  histogramColoring: 0,
  paletteMinIter: 0,
  paletteMaxIter: 200,
  paletteAutoFit: true,

  re: "-0.5",
  im: "0",
  zoom: 3,
};

/** The view that "home" means for a power: the initial config's view,
 * except that multibrots (power 3+) center on re 0. The Mandelbrot set
 * leans left of its main cardioid's center at 0, so -0.5 frames it, but a
 * multibrot is rotationally symmetric about 0. Minibrot centering
 * (MandelbrotMap.centerOnPoint) follows the same convention. */
export function homeView(
  initial: Pick<MandelbrotConfig, "re" | "im" | "zoom">,
  power: number,
): Pick<MandelbrotConfig, "re" | "im" | "zoom"> {
  return {
    re: power === 2 ? initial.re : "0",
    im: initial.im,
    zoom: initial.zoom,
  };
}

export const COLORING_METHODS = [
  "standard",
  "distanceEstimate",
  "atomDomain",
] as const;

/** Whether the config's coloring method fixes the palette domain (the
 * distance-estimate and atom-domain methods), making the palette range
 * inapplicable. */
export function isFixedPaletteMethod(config: MandelbrotConfig): boolean {
  return config.coloringMethod !== "standard";
}

// Ceiling on the tile-resolution multiplier when supersampling: 800px tiles,
// 16 times the pixels of the layout size. It holds wherever the setting was
// chosen: "4" picked on a dpr-1 screen must not become 8x when the window
// moves to a dpr-2 one.
const MAX_SUPERSAMPLING_FACTOR = 4;

// Native may exceed that on a dense or zoomed-in display, up to 1600px tiles.
const MAX_NATIVE_FACTOR = 8;

// The settings that are fixed multiples of the tile's layout size, whatever
// the display's density.
const LAYOUT_FACTORS: ReadonlyMap<string, number> = new Map([
  ["layout-quarter", 0.25],
  ["layout-half", 0.5],
  ["layout", 1],
]);

/** The tile-resolution multiplier for a supersampling setting value.
 * "layout" is 1 (the CSS layout size — the browser upscales it on
 * high-density displays), and "layout-half" and "layout-quarter" are
 * fractions of it, trading sharpness for speed; "native" is the
 * devicePixelRatio, matching the screen pixel-for-pixel; the numeric values
 * are multiples of native, so the browser's downscale back to the screen is
 * always a whole number of samples per device pixel — true anti-aliasing
 * with no interpolation artifacts, on fractional ratios too. A multiple that
 * would exceed MAX_SUPERSAMPLING_FACTOR resolves to the largest that
 * doesn't, or to native. Anything malformed falls back to "layout". */
export function supersamplingFactorForSetting(setting: string): number {
  const layoutFactor = LAYOUT_FACTORS.get(setting);
  if (layoutFactor !== undefined) {
    return layoutFactor;
  }
  const native = Math.min(window.devicePixelRatio || 1, MAX_NATIVE_FACTOR);
  if (setting === "native") {
    return native;
  }
  const multiple = Number(setting);
  if (!Number.isFinite(multiple) || multiple <= 0) {
    return 1;
  }
  const maxMultiple = Math.floor(MAX_SUPERSAMPLING_FACTOR / native);
  return native * Math.max(1, Math.min(multiple, maxMultiple));
}

/** Whether a supersampling setting value renders above the display's native
 * resolution, leaving the browser to scale the tiles down. */
export function isSupersampled(setting: string): boolean {
  return (
    supersamplingFactorForSetting(setting) >
    supersamplingFactorForSetting("native")
  );
}

/** The tile-resolution multiplier for the config's supersampling setting. */
export function supersamplingFactor(config: MandelbrotConfig): number {
  return supersamplingFactorForSetting(config.supersampling);
}

type NumericConfigKey = {
  [K in keyof MandelbrotConfig]: MandelbrotConfig[K] extends number ? K : never;
}[keyof MandelbrotConfig];
type BooleanConfigKey = {
  [K in keyof MandelbrotConfig]: MandelbrotConfig[K] extends boolean
    ? K
    : never;
}[keyof MandelbrotConfig];

// How a settings change takes effect:
// - "recolor": only affects how cached escape values map to colors, so the
//   on-screen tiles are repainted in place — no re-render.
// - "rerender": affects the escape values (or the tiles' pixel density), so
//   every tile re-renders.
// - "none": the change itself repaints nothing; its wiring applies any
//   visual effect explicitly (paletteAutoFit refits only when enabled).
export type SettingEffect = "recolor" | "rerender" | "none";

type BaseSpec = {
  // Also rendered as the id/name of the setting's input element, which the
  // stylesheet and <label for> wiring rely on.
  key: keyof MandelbrotConfig;
  // Query parameter in share URLs; settings without one (supersampling,
  // smoothUpscaling, renderer) are device-specific and deliberately not shared.
  urlParam?: string;
  effect: SettingEffect;
};

export type NumberSpec = BaseSpec & {
  key: NumericConfigKey;
  control: "number";
  min: number;
  max: number;
  allowFraction?: boolean;
  // Changing this setting moves the map back to the initial view (the
  // power picks a different fractal, so the old position is meaningless).
  resetView?: boolean;
};
// A numeric setting with no sidebar input: it is set programmatically (the
// palette bounds, via the histogram markers or the auto fit) but still rides
// share URLs and participates in resets.
export type VirtualNumberSpec = BaseSpec & {
  key: NumericConfigKey;
  control: "virtualNumber";
  min: number;
  max: number;
};
export type SliderSpec = BaseSpec & {
  key: NumericConfigKey;
  control: "slider";
};
export type SelectSpec = BaseSpec & {
  key: "palette" | "coloringMethod" | "supersampling" | "renderer";
  control: "select";
};
export type SelectNumberSpec = BaseSpec & {
  key: NumericConfigKey;
  control: "selectNumber";
};
export type CheckboxSpec = BaseSpec & {
  key: BooleanConfigKey;
  control: "checkbox";
};
// Arbitrary-precision decimal strings (re, im); only their approximate
// magnitude is range-checked.
export type CoordinateSpec = BaseSpec & {
  key: "re" | "im";
  control: "coordinate";
  min: number;
  max: number;
};
// The zoom setting: stored (and shared via URL) as the effective zoom level,
// but displayed and edited as a magnification factor (see magnification.ts).
// min/max bound the underlying zoom level, not the magnification.
export type MagnificationSpec = BaseSpec & {
  key: "zoom";
  control: "magnification";
  min: number;
  max: number;
};

export type SettingSpec =
  | NumberSpec
  | VirtualNumberSpec
  | SliderSpec
  | SelectSpec
  | SelectNumberSpec
  | CheckboxSpec
  | CoordinateSpec
  | MagnificationSpec;

export const settingsSchema: SettingSpec[] = [
  // View
  {
    key: "re",
    control: "coordinate",
    urlParam: "re",
    effect: "rerender",
    min: -2,
    max: 2,
  },
  {
    key: "im",
    control: "coordinate",
    urlParam: "im",
    effect: "rerender",
    min: -2,
    max: 2,
  },
  {
    key: "zoom",
    control: "magnification",
    urlParam: "z",
    effect: "rerender",
    min: 0,
    max: 10 ** 6,
  },
  // Render settings
  {
    key: "maxIterations",
    control: "number",
    urlParam: "i",
    effect: "rerender",
    min: 1,
    max: 10 ** 9,
  },
  {
    key: "power",
    control: "number",
    urlParam: "e",
    effect: "rerender",
    min: 2,
    max: 10 ** 9,
    resetView: true,
  },
  // Coloring method: what the cached per-pixel values encode (escape time,
  // boundary distance, or atom-domain period), so switching re-renders.
  // Legacy share URLs carried the methods as the "de"/"ad" boolean params;
  // parseShareParams still honors those.
  {
    key: "coloringMethod",
    control: "select",
    urlParam: "m",
    effect: "rerender",
  },
  { key: "supersampling", control: "select", effect: "rerender" },
  // Effect "none": a style on the map, applied by MandelbrotMap.
  { key: "smoothUpscaling", control: "checkbox", effect: "none" },
  // Effect "none": the wiring re-renders only if the change moves the view
  // between the CPU and the GPU (applyRendererChange).
  { key: "renderer", control: "select", effect: "none" },
  // Diagnostics overlay: toggling it only draws/clears a cosmetic overlay on
  // the already-rendered tiles, so its effect is "none" and the wiring
  // repaints the on-screen tiles explicitly (see wireCheckboxInput).
  { key: "showTierOverlay", control: "checkbox", effect: "none" },
  // Color scheme
  { key: "palette", control: "select", urlParam: "c", effect: "recolor" },
  {
    key: "colorDensity",
    control: "number",
    urlParam: "cc",
    effect: "recolor",
    min: 1,
    max: 100,
  },
  // Palette offset: a phase shift of the palette along the range (0–100% of
  // one palette length). Recolor-only, like the other palette-application
  // settings; parseShareParams clamps its "po" parameter below.
  {
    key: "paletteOffset",
    control: "slider",
    urlParam: "po",
    effect: "recolor",
  },
  {
    key: "reverseColors",
    control: "checkbox",
    urlParam: "r",
    effect: "recolor",
  },
  {
    key: "smoothColoring",
    control: "checkbox",
    urlParam: "sc",
    effect: "rerender",
  },
  // Adjust colors
  {
    key: "shiftHueAmount",
    control: "slider",
    urlParam: "h",
    effect: "recolor",
  },
  {
    key: "saturateAmount",
    control: "slider",
    urlParam: "s",
    effect: "recolor",
  },
  { key: "lightenAmount", control: "slider", urlParam: "l", effect: "recolor" },
  {
    key: "colorSpace",
    control: "selectNumber",
    urlParam: "cs",
    effect: "recolor",
  },
  // Palette range ("pm" is serialized as auto/manual rather than the raw
  // boolean; see buildShareUrl/parseShareParams). The bounds have no sidebar
  // inputs — they are set by dragging the histogram markers or by the auto
  // fit — but keep their share-URL parameters.
  //
  // Color mapping: how strongly the palette is equalized to the visible
  // distribution inside the window (0 linear .. 100 histogram coloring).
  // Effect "none": a change reshapes the equalization table, which the
  // wiring applies via an explicit CDF rebuild + recolor
  // (applyPaletteWindowChange), not a plain recolor. Share URLs that predate
  // the parameter omit it and keep the linear default, so old links render
  // unchanged.
  {
    key: "histogramColoring",
    control: "slider",
    urlParam: "pmap",
    effect: "none",
  },
  {
    key: "paletteMinIter",
    control: "virtualNumber",
    urlParam: "pmin",
    effect: "recolor",
    min: -(10 ** 9),
    max: 10 ** 9,
  },
  {
    key: "paletteMaxIter",
    control: "virtualNumber",
    urlParam: "pmax",
    effect: "recolor",
    min: -(10 ** 9),
    max: 10 ** 9,
  },
  {
    key: "paletteAutoFit",
    control: "checkbox",
    urlParam: "pm",
    effect: "none",
  },
];

/** The subset of the config the wasm coloring code consumes, in the shape
 * the worker protocol (and the Rust `ColoringOptions` struct) expects.
 *
 * `paletteCdf` is the equalization table for histogram coloring — viewport
 * state rather than a config value, so callers that own one (the map's
 * viewport-global table, a thumbnail's private fit) pass it explicitly;
 * omitting it yields the linear mapping. */
export function coloringOptions(
  config: MandelbrotConfig,
  paletteCdf?: Float32Array | null,
): ColoringOptions {
  const options: ColoringOptions = {
    palette: config.palette,
    reverseColors: config.reverseColors,
    shiftHueAmount: config.shiftHueAmount,
    saturateAmount: config.saturateAmount,
    lightenAmount: config.lightenAmount,
    colorSpace: config.colorSpace,
    paletteMinIter: config.paletteMinIter,
    paletteMaxIter: config.paletteMaxIter,
    colorDensity: config.colorDensity,
    // The config stores the offset as a 0–100 percentage of one palette
    // length; the wasm consumes it as 0..1.
    paletteOffset: config.paletteOffset / 100,
    // The worker protocol (and the Rust struct behind it) carries the two
    // methods as independent flags; the single-select method guarantees at
    // most one is set.
    distanceEstimate: config.coloringMethod === "distanceEstimate",
    atomDomain: config.coloringMethod === "atomDomain",
  };

  if (paletteCdf && paletteCdf.length > 0) {
    // A plain array (not the Float32Array itself) so the payload stays a
    // simple JSON-shaped object for the worker's serde deserialization.
    options.paletteCdf = Array.from(paletteCdf);
  }

  return options;
}

// Derivation policy — how surfaces that consume the config outside the tile
// layer treat fitted and device-specific state:
// - Auto-fitted values (the palette window under paletteAutoFit, the
//   equalization CDF) are viewport state, not settings. Surfaces whose
//   pixels are not the viewport's (the Julia thumbnail, the minimap) re-fit
//   over their own pixels via standaloneColoring below; consumers that extend
//   the viewport inherit them. Image exports keep the on-screen mapping, and
//   zoom animations under histogram coloring extend it to every depth, unless
//   the user picks the option that re-fits instead.
// - Serialization (share URLs) shares the recipe — the settings plus the
//   auto/manual mode — so a recipient's view refits itself; a consumer that
//   must reproduce the result pins it explicitly (the PNG and data-export
//   metadata serialize the resolved window as manual).
// - Resolution settings (supersampling) are per-surface choices, never
//   derived or shared; diagnostics (the tier overlay) are viewport-only.

/** Options for a standalone coloring derivation (see the policy above). */
export type StandaloneColoringOptions = {
  // Keep the fixed-palette method flags (distance estimate, atom domain).
  // The minimap keeps them — it is a view of the Mandelbrot set itself, so
  // it should match the on-screen rendering mode — while the Julia thumbnail
  // drops them: they are view techniques its escape-time render does not
  // share.
  keepMethodFlags?: boolean;
  // The surface's own fitted palette window; zeroed when omitted (the
  // placeholder for "my fit hasn't run yet" — never the map's window).
  window?: { min: number; max: number };
  // The surface's own equalization table; the linear mapping when omitted —
  // never the map's viewport-global table.
  paletteCdf?: Float32Array | null;
};

/** The coloring options for a surface that renders outside the viewport: the
 * map's appearance settings with every piece of viewport-fitted state
 * replaced by the surface's own (or a placeholder). The map's palette window
 * and equalization table describe the on-screen view's iteration counts —
 * at depth they dwarf a standalone render's, clamping it to one end of the
 * gradient — so standalone surfaces run their own fit and pass its results
 * here. */
export function standaloneColoring(
  config: MandelbrotConfig,
  options: StandaloneColoringOptions = {},
): ColoringOptions {
  const { keepMethodFlags = false, window: fit, paletteCdf = null } = options;

  const coloring: ColoringOptions = {
    ...coloringOptions(config, paletteCdf),
    paletteMinIter: fit ? fit.min : 0,
    paletteMaxIter: fit ? fit.max : 0,
  };

  if (!keepMethodFlags) {
    coloring.distanceEstimate = false;
    coloring.atomDomain = false;
  }

  return coloring;
}

/** Fingerprint of every setting that can change a standalone surface's
 * pixels, so its refresh can tell a real settings change from the palette
 * window refits the tile layer performs on every pan at depth (the surface's
 * `coloring` comes from standaloneColoring, which excludes the map's
 * window). The color-mapping strength rides separately: the surface builds
 * its own equalization table, but moving the slider still changes its
 * pixels. */
export function renderSettingsFingerprint(
  config: MandelbrotConfig,
  coloring: ColoringOptions,
): string {
  return JSON.stringify({
    coloring,
    histogramColoring: config.histogramColoring,
    maxIterations: config.maxIterations,
    power: config.power,
    smoothColoring: config.smoothColoring,
  });
}

/** The shared parameters for the given config as a plain object keyed by URL
 * parameter name, e.g. `{ re, im, z, i, e, c, ... }`. Single source of truth
 * for both the share URL and the PNG metadata blob, so the two never drift. */
export function buildShareParams(
  config: MandelbrotConfig,
): Record<string, string> {
  const params: Record<string, string> = {};

  for (const spec of settingsSchema) {
    if (!spec.urlParam) {
      continue;
    }
    params[spec.urlParam] =
      spec.key === "paletteAutoFit"
        ? config.paletteAutoFit
          ? "auto"
          : "manual"
        : String(config[spec.key]);
  }

  return params;
}

/** The share URL encoding the given config, one query parameter per
 * schema entry that has one. */
export function buildShareUrl(config: MandelbrotConfig): string {
  const url = new URL(window.location.origin);

  for (const [param, value] of Object.entries(buildShareParams(config))) {
    url.searchParams.set(param, value);
  }

  return url.toString();
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** Parses share-URL parameters into config overrides. A share URL is only
 * honored when it carries a complete, valid view (re, im, z); otherwise
 * nothing is applied. Malformed or out-of-range values fall back to the
 * current defaults by being omitted. */
export function parseShareParams(search: string): Partial<MandelbrotConfig> {
  const params = new URLSearchParams(search);

  const re = params.get("re");
  const im = params.get("im");
  const zoom = params.get("z");
  if (
    !re ||
    !im ||
    !zoom ||
    !isValidDecimalCoordinate(re) ||
    !isValidDecimalCoordinate(im)
  ) {
    return {};
  }

  // Partial<MandelbrotConfig> can't be assigned through a union-typed key,
  // so the writes below go through this loosened view of the same object.
  const parsed: Partial<MandelbrotConfig> = {};
  const assign = parsed as Record<string, string | number | boolean>;
  parsed.re = re;
  parsed.im = im;
  parsed.zoom = Number(zoom);

  for (const spec of settingsSchema) {
    if (
      !spec.urlParam ||
      spec.key === "re" ||
      spec.key === "im" ||
      spec.key === "zoom" ||
      spec.key === "paletteAutoFit"
    ) {
      continue;
    }
    const raw = params.get(spec.urlParam);
    if (!raw) {
      continue;
    }

    switch (spec.control) {
      case "number":
      case "virtualNumber": {
        const value = Number(raw);
        if (!Number.isNaN(value)) {
          assign[spec.key] = clamp(value, spec.min, spec.max);
        }
        break;
      }
      case "slider":
      case "selectNumber": {
        const value = Number(raw);
        if (!Number.isNaN(value)) {
          assign[spec.key] = value;
        }
        break;
      }
      case "select":
        assign[spec.key] = raw;
        break;
      case "checkbox":
        assign[spec.key] = raw === "true";
        break;
    }
  }

  const paletteMode = params.get("pm");
  if (paletteMode === "auto" || paletteMode === "manual") {
    parsed.paletteAutoFit = paletteMode === "auto";
  } else if (params.get("pmin") || params.get("pmax")) {
    // Legacy share URLs predate the auto-fit setting; explicit palette values
    // imply the sender tuned them by hand, so preserve that appearance.
    parsed.paletteAutoFit = false;
  }

  // An unknown method value falls back to the default by omission.
  if (
    parsed.coloringMethod !== undefined &&
    !(COLORING_METHODS as readonly string[]).includes(parsed.coloringMethod)
  ) {
    delete parsed.coloringMethod;
  }

  // The generic slider parse above has no range metadata, so clamp "pmap"
  // to the slider's range here; malformed or absent values fall back to the
  // linear default by omission.
  if (typeof parsed.histogramColoring === "number") {
    parsed.histogramColoring = clamp(
      Math.round(parsed.histogramColoring),
      0,
      100,
    );
  }
  // The palette offset ("po") is likewise a slider with no range metadata.
  if (typeof parsed.paletteOffset === "number") {
    parsed.paletteOffset = clamp(Math.round(parsed.paletteOffset), 0, 100);
  }
  // Legacy share URLs carried the coloring methods as two boolean params.
  // Distance estimate wins when both are set, matching the renderer's
  // precedence back then.
  if (parsed.coloringMethod === undefined) {
    if (params.get("de") === "true") {
      parsed.coloringMethod = "distanceEstimate";
    } else if (params.get("ad") === "true") {
      parsed.coloringMethod = "atomDomain";
    }
  }

  return parsed;
}
