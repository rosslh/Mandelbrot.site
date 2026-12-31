// The protocol between the main thread and the render worker (worker.js),
// plus the tile-space geometry type both sides speak. The payload shapes
// mirror the serde structs in mandelbrot/src/lib.rs (`TileRenderOptions`,
// `ColoringOptions`); field names must stay in sync with those structs'
// camelCase renames.

import type { FunctionThread } from "threads";
import type { KeyframeTile } from "./keyframes";
import type { SteadyMapping } from "./steadyColors";

// A rectangle in Leaflet tile coordinates. A tile coordinate `v` at `zoom`
// maps to the complex offset ((v / 2^(zoom - 2)) * (tileSize / 128) - 4)
// * 2^-zoomOffset from the world origin.
export type TileRect = {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  zoom: number;
};

// Color and palette settings shared by tile rendering and in-place
// recoloring. None of these affect escape values, so any change to them can
// be applied by recoloring cached tiles instead of re-rendering.
export type ColoringOptions = {
  palette: string;
  reverseColors: boolean;
  shiftHueAmount: number;
  saturateAmount: number;
  lightenAmount: number;
  colorSpace: number;
  paletteMinIter: number;
  paletteMaxIter: number;
  // How many times the palette repeats across the palette range; cyclical
  // palettes wrap, others boomerang (alternate direction) to stay seamless.
  colorDensity: number;
  // Palette shift in palette lengths, 0..1. With two or more cycles (or on
  // a cyclical palette) the pattern phase-shifts seamlessly; a single pass
  // rotates modulo 1 instead, keeping every color in use at the cost of a
  // seam where the palette's ends meet. Like colorDensity it applies in
  // every coloring method, including the fixed-palette ones.
  paletteOffset: number;
  // Distance-estimate coloring method (issue #46): the cached values are a
  // palette-independent brightness in [0, 1] rather than iteration counts, so
  // the palette maps them over the fixed 0..1 range and the min/max iteration
  // thresholds are ignored.
  distanceEstimate: boolean;
  // Atom-domain coloring method (issue #45): the cached values are a
  // palette-independent, period-scattered value in [0, 1) (each detected
  // period gets a distinct categorical band) rather than iteration counts, so
  // the palette maps them over the fixed 0..1 range and the min/max iteration
  // thresholds are ignored.
  atomDomain: boolean;
  // Histogram-coloring equalization lookup table: a
  // monotone CDF over the palette window, sampled uniformly across [0, 1]
  // (built client-side from the visible escape-value distribution, see
  // buildPaletteCdf in TileCache.ts). Riding here means renders and recolors
  // share the same table, keeping the two byte-identical and every tile on
  // one viewport-global mapping. Absent means the linear mapping — exactly
  // the behavior this option predates. The fixed-palette modes (distance
  // estimate, atom domains) ignore it.
  paletteCdf?: number[];
};

// Everything a tile render needs, as one object handed through the worker
// to the wasm `render_tile` entrypoint.
export type TileRenderPayload = {
  originRe: string;
  originIm: string;
  bounds: TileRect;
  zoomOffset: number;
  maxIterations: number;
  power: number;
  imageWidth: number;
  imageHeight: number;
  // Baked into the returned escape values (unlike `coloring`, which only
  // affects the RGBA bytes), so changing it requires a re-render.
  smoothColoring: boolean;
  // Whether to return the per-pixel escape values used for recoloring; the
  // offscreen image-export path skips them to avoid the extra transfer.
  includeValues: boolean;
  // False for renders that only read the escape values: skips coloring them
  // and leaves the response's image empty. Omitted means true.
  includeImage?: boolean;
  coloring: ColoringOptions;
  // Render pixels per displayed (CSS layout) pixel: the supersampling
  // factor, or an export's resolution relative to the on-screen view.
  // Distance-estimate renders measure distance against the displayed pixel,
  // so supersampling sharpens the boundary without thinning it (issue #54).
  // Omitted means 1.
  pixelRatio?: number;
};

export type CalculateRequest = {
  type: "calculate";
  payload: TileRenderPayload;
  // Set to render on the GPU instead of wasm (see MandelbrotMap.gpuRequest).
  // The worker throws if that fails, and the caller falls back to wasm.
  // `inject` is a test-only failure mode.
  gpu?: { inject: string | null };
};

// How one frame of a zoom animation is colored. `steady` replaces the
// equalization table with the mapping every frame shares (steadyColors.ts),
// blended at `strength` with the linear mapping over the coloring's window.
export type FrameColoring = {
  coloring: ColoringOptions;
  steady: { mapping: SteadyMapping; strength: number } | null;
};

// Renders one tile of an animation keyframe and returns the parts of the
// video's frames it covers (see keyframes.ts and keyframeTile.ts).
export type KeyframeTilePayload = {
  // The tile's samples. Must include the escape values.
  render: TileRenderPayload;
  tile: KeyframeTile;
  // One for each of the tile's pieces.
  colorings: FrameColoring[];
  frameWidth: number;
  frameHeight: number;
};
export type KeyframeTileRequest = {
  type: "keyframeTile";
  payload: KeyframeTilePayload;
};

// A Julia thumbnail render (issue #12). Unlike a Mandelbrot tile the view is
// fixed (the whole set is framed), so only the parameter `c` under the cursor
// plus the shared appearance settings ride along — no origin or tile geometry.
// Mirrors the serde `JuliaRenderOptions` struct in mandelbrot/src/lib.rs.
export type JuliaRenderPayload = {
  cRe: number;
  cIm: number;
  maxIterations: number;
  power: number;
  imageWidth: number;
  imageHeight: number;
  smoothColoring: boolean;
  // Whether to return the per-pixel escape values, so the panel can refit the
  // palette to the thumbnail's own iteration range and recolor (auto palette
  // mode); skipped otherwise to avoid the transfer.
  includeValues: boolean;
  coloring: ColoringOptions;
};
export type JuliaRequest = {
  type: "julia";
  payload: JuliaRenderPayload;
};

// A single point in the complex plane, described exactly like a tile render
// (world origin plus a fractional Leaflet tile coordinate). Mirrors the serde
// `PointQueryOptions` struct in mandelbrot/src/lib.rs.
export type PointQueryPayload = {
  originRe: string;
  originIm: string;
  tileX: number;
  tileY: number;
  tileZoom: number;
  zoomOffset: number;
  maxIterations: number;
  power: number;
};
// Requests the exterior distance estimate from a point to the set boundary.
export type DistanceEstimateRequest = {
  type: "distanceEstimate";
  payload: PointQueryPayload;
};
// Requests the period of the attracting cycle at a point (in-set points only).
export type PeriodRequest = {
  type: "period";
  payload: PointQueryPayload;
};
// Requests the exact center (nucleus) of the minibrot around a clicked point.
// Mirrors the serde `NucleusQueryOptions` struct in mandelbrot/src/lib.rs.
export type NucleusQueryPayload = PointQueryPayload & {
  // Distance from the point to the farthest viewport corner, in tile units
  // at `tileZoom`: the search never returns a nucleus beyond it.
  viewRadius: number;
};
export type NucleusRequest = {
  type: "minibrotNucleus";
  payload: NucleusQueryPayload;
};
export type RecolorPayload = {
  // Per-pixel smoothed escape values captured when the tile was rendered.
  values: Float32Array;
  coloring: ColoringOptions;
};
export type RecolorRequest = { type: "recolor"; payload: RecolorPayload };
export type OptimisePayload = { buffer: ArrayBuffer };
export type OptimiseRequest = { type: "optimise"; payload: OptimisePayload };
// Tier-up warmup for the deep general-exponent (multibrot) perturbation
// kernel; returns nothing. Sent once per worker at pool spawn when the
// view's power != 2 and it is already at deep-zoom depth.
export type WarmupGeneralRequest = { type: "warmupGeneral" };
// Tier-up warmup for the direct-tier general-exponent stream kernel;
// returns nothing. Sent once per worker at pool spawn when the view's
// power != 2 at direct depth (effective zoom < DEEP_ZOOM_THRESHOLD).
export type WarmupGeneralDirectRequest = { type: "warmupGeneralDirect" };
// Tier-up warmup for the perturbation-f64 stream kernel; returns nothing.
// Sent once per worker at pool spawn when the view is already at deep-zoom
// depth (power 2, effective zoom >= DEEP_ZOOM_THRESHOLD).
export type WarmupDeepRequest = { type: "warmupDeep" };
// Tier-up warmup for the hybrid float-exp stream kernel; returns nothing.
// Sent once per worker at pool spawn when the view is already at float-exp
// depth (power 2, effective zoom >= FLOAT_EXP_THRESHOLD).
export type WarmupFloatExpRequest = { type: "warmupFloatExp" };
export type WorkerRequest =
  | CalculateRequest
  | KeyframeTileRequest
  | JuliaRequest
  | DistanceEstimateRequest
  | PeriodRequest
  | NucleusRequest
  | OptimiseRequest
  | RecolorRequest
  | WarmupGeneralRequest
  | WarmupGeneralDirectRequest
  | WarmupDeepRequest
  | WarmupFloatExpRequest;

export type MandelbrotResponse = {
  image: Uint8Array;
  // Per-pixel smoothed escape values for recoloring; null when the request
  // did not ask for them (offscreen image export).
  values: Float32Array | null;
  // Escaped-pixel iteration range of the tile; null when the tile is
  // entirely inside the set.
  minIter: number | null;
  maxIter: number | null;
  // Which precision path rendered the tile, as a `RenderTier` discriminant
  // (see tierOverlay.ts / the Rust `RenderTier` enum). Drives the diagnostics
  // overlay (issue #50).
  tier: number;
  // Which renderer drew the tile. Exposed on the tile canvas as data-lane,
  // which drives the renderer setting's status and lets tests tell the two
  // apart.
  lane: "wasm" | "gpu";
};
// RGB bytes of each of the tile's pieces, in order. Where two keyframes
// overlap, each one's bytes are scaled by its share, so they add up.
export type KeyframeTileResponse = Uint8ClampedArray[];
export type OptimiseResponse = ArrayBuffer;
export type RecolorResponse = Uint8Array;
// Exterior distance estimate in complex-plane units, or negative when the
// point is inside the set (no exterior distance).
export type DistanceEstimateResponse = number;
// Period of the attracting cycle, or 0 when the point is not in the set (or no
// cycle was resolved).
export type PeriodResponse = number;
// The nucleus as arbitrary-precision decimal strings (plain or scientific
// notation) plus its period, or null when no minibrot center within the view
// was found.
export type NucleusResponse = {
  re: string;
  im: string;
  period: number;
} | null;
export type WorkerResponse =
  | MandelbrotResponse
  | KeyframeTileResponse
  | DistanceEstimateResponse
  | PeriodResponse
  | NucleusResponse
  | OptimiseResponse
  | RecolorResponse;

export type TaskThread = FunctionThread<[WorkerRequest], WorkerResponse>;
