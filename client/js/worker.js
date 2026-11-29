import { expose } from "threads/worker";
import initOxipngST, {
  optimise as optimiseST,
} from "../node_modules/@jsquash/oxipng/codec/pkg/squoosh_oxipng.js";

let oxipngInitialized = false;

async function ensureOxipngInitialized() {
  if (!oxipngInitialized) {
    await initOxipngST();
    oxipngInitialized = true;
  }
}

// Relaxed-SIMD feature probe (wasm-feature-detect's detection module: a
// v128-returning function ending in i8x16.relaxed_swizzle). Engines with
// relaxed SIMD (Chrome 114+/Firefox 125+) validate it and get the hardware-
// FMA build (pkg-relaxed, ~30% faster quadratic escape loop); engines
// without it (all Safari) fail validation and get the byte-exact simd128
// build. The two pkgs are separate lazy chunks, so each visitor downloads
// only the one their engine selected (the service worker precaches both in
// the background for offline use). Output between the two builds differs by
// float-rounding class only, gated by the statistical-equivalence tier
// (bench/LOG.md 2026-07-10).
const supportsRelaxedSimd = WebAssembly.validate(
  new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1,
    13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11,
  ]),
);

(supportsRelaxedSimd
  ? import("../../mandelbrot/pkg-relaxed")
  : import("../../mandelbrot/pkg")
)
  .then(async (wasm) => {
    wasm.init();

    // The payload object passes straight through to the wasm entrypoint;
    // its shape mirrors the serde `TileRenderOptions` struct (and the
    // TileRenderPayload type in protocol.ts).
    const computeTile = (params) => wasm.render_tile(params);

    // Renders a throwaway view twice to consume V8's wasm tier-up budget;
    // warmups differ only in view geometry, so appearance fields are fixed
    // here (the palette range spans the full budget, matching real tiles).
    const warmupRender = (label, view) => {
      try {
        for (let i = 0; i < 2; i++) {
          computeTile({
            smoothColoring: true,
            includeValues: false,
            coloring: {
              palette: "turbo",
              colorDensity: 1,
              reverseColors: false,
              shiftHueAmount: 0,
              saturateAmount: 0,
              lightenAmount: 0,
              colorSpace: 2,
              paletteMinIter: 0,
              paletteMaxIter: view.maxIterations,
            },
            ...view,
          }).free();
        }
      } catch (warmupError) {
        console.warn(`wasm ${label} warmup failed:`, warmupError);
      }
    };

    // Warm the SIMD escape loops before accepting tiles. V8 runs wasm under
    // Liftoff until TurboFan tiers it up, and Liftoff executes the f64x2
    // pixel-pair loops several times slower than tiered code; without this,
    // every page load renders its first tiles at Liftoff speed in every
    // worker (measured +18% navigation-to-rendered at high iteration counts,
    // bench/LOG.md 2026-07-04). Two small boundary-rich renders consume the
    // tier-up budget during pool spawn instead. Must stay on the exponent-2
    // path (the paired loop) and avoid interior tiles (the rect_in_set
    // short-circuit would skip the escape loop).
    warmupRender("init", {
      originRe: "-0.7436438870371587",
      originIm: "0.1318259042053119",
      bounds: { xMin: 655, xMax: 656, yMin: 655, yMax: 656, zoom: 10 },
      zoomOffset: 0,
      maxIterations: 1000,
      power: 2,
      imageWidth: 64,
      imageHeight: 64,
    });

    // The general-exponent perturbation kernel is a separate wasm function
    // (one instantiation shared by all exponents != 2), so the init warmup
    // above never tiers it up and deep multibrot tiles would run it at
    // Liftoff speed (measured: only -8% instead of -45% end-to-end on the
    // e52 view, bench/LOG.md 2026-07-08). The pool requests this extra
    // warmup at spawn only when the current view uses power != 2, so
    // ordinary loads pay nothing (the unconditional version cost every
    // light page load ~70 ms). Two tiny low-budget renders of a deep
    // exponent-52 boundary view (5% interior, escapers mean ~140
    // iterations, so the border check fails fast and every pixel streams
    // through the kernel) consume the tier-up budget.
    const warmupGeneralKernel = () =>
      warmupRender("general-kernel", {
        originRe: "-0.561760682385648",
        originIm: "-0.7341970302369814",
        bounds: { xMin: 2621, xMax: 2622, yMin: 2621, yMax: 2622, zoom: 12 },
        zoomOffset: 38,
        maxIterations: 300,
        power: 52,
        imageWidth: 32,
        imageHeight: 32,
      });

    // The direct-tier general-exponent stream kernel (exponent != 2,
    // effective zoom < 47) is yet another separate wasm function — distinct
    // from both the quadratic kernel the init warmup tiers and the deep
    // general perturbation kernel above — so direct multibrot first tiles
    // would render at Liftoff speed for their entire duration (the stream
    // kernel is one call per wave). The pool requests this warmup at spawn
    // only when the current view uses power != 2 at direct depth.
    // Boundary-rich view just past the degree-6 multibrot cusp (~82%
    // escapers at ~27 iterations mean, probed 2026-07-10), 128px for
    // execution volume; the kernel instantiation is shared by all
    // exponents != 2, so warming with exponent 6 covers every multibrot.
    const warmupGeneralDirectKernel = () =>
      warmupRender("direct-general kernel", {
        originRe: "0.5975",
        originIm: "0",
        bounds: { xMin: 655, xMax: 656, yMin: 655, yMax: 656, zoom: 10 },
        zoomOffset: 0,
        maxIterations: 2000,
        power: 6,
        imageWidth: 128,
        imageHeight: 128,
      });

    // The perturbation-f64 stream kernel (exponent 2, effective zoom >= 47)
    // is also a separate wasm function from the direct loop the init warmup
    // exercises, so deep-zoom first tiles run it at Liftoff speed: an
    // execution-volume probe measured heavy pf64 loads 10-16% slower end to
    // end without extra spawn warmup (bench/LOG.md 2026-07-08). The pool
    // requests this warmup at spawn only when the initial view is already at
    // deep-zoom depth, so shallow loads pay nothing. Boundary-rich dendrite
    // tile (0% interior, escapers mean ~40 iterations, so nothing
    // short-circuits and lanes refill constantly); 256px at ~2.6M iterations
    // per render gives the kernel enough execution volume to tier up, and
    // the 2000-step arbitrary-precision reference orbit warms the dashu code
    // that deep views run cold per worker. ~30/~16 ms per render
    // (Liftoff/tiered), only on loads that take seconds anyway.
    const warmupDeepKernel = () =>
      warmupRender("deep-zoom kernel", {
        originRe: "0",
        originIm: "1",
        bounds: { xMin: 2621, xMax: 2622, yMin: 2621, yMax: 2622, zoom: 12 },
        zoomOffset: 36,
        maxIterations: 2000,
        power: 2,
        imageWidth: 256,
        imageHeight: 256,
      });

    // The hybrid float-exp stream kernel (exponent 2, effective zoom >= 250)
    // is yet another separate wasm function, so float-exp first tiles would
    // run it at Liftoff speed (the stream kernel is one call per tile, so
    // tier-up never lands mid-tile; see bench/LOG.md 2026-07-08 on the
    // general kernel). The pool requests this warmup at spawn only when the
    // initial view is already at float-exp depth. Same boundary-rich
    // dendrite tile as the deep-zoom warmup but at effective zoom 260, where
    // pixel deltas promote to the kernel's f64 phase immediately; the
    // reference orbit also warms the higher-precision dashu path float-exp
    // views pay per worker.
    const warmupFloatExpKernel = () =>
      warmupRender("float-exp kernel", {
        originRe: "0",
        originIm: "1",
        bounds: { xMin: 2621, xMax: 2622, yMin: 2621, yMax: 2622, zoom: 12 },
        zoomOffset: 248,
        maxIterations: 1500,
        power: 2,
        imageWidth: 128,
        imageHeight: 128,
      });

    // WebGPU lane (backlog G2). Off unless the main thread switches it on
    // with a "configureLane" request; today only the localhost-only
    // forced-lane switch does (see renderLane.ts), so production loads never
    // touch the GPU. When on, covered tiles render their escape values on
    // the GPU and color them through the same wasm recolor path as cached
    // tiles; any GPU error renders that tile through wasm instead, and a
    // lost device turns the lane off for this worker.
    let gpuLane = null;
    const configureLane = async ({ lane, inject }) => {
      if (lane !== "gpu") {
        gpuLane = null;
        return "wasm";
      }
      try {
        const module = await import("./gpu.js");
        // Kept as the lane object itself: its `usable` getter must stay
        // live, so it turns false when the device is lost.
        gpuLane = await module.createGpuLane({ inject });
      } catch (gpuError) {
        console.warn("GPU lane unavailable, using wasm:", gpuError);
        gpuLane = null;
        return "wasm";
      }
      // Compile and run each kernel once at the default tile size, so the
      // first real tile neither pays the driver's first-dispatch cost nor
      // regrows the buffers. A failed warmup keeps the lane: tiles still try
      // it and fall back per tile (this is the "lost" injection's path), and
      // a lost device turns it off.
      const warmups = [
        // df32 direct: a boundary-crossing shallow view.
        {
          originRe: "-0.75",
          originIm: "0",
          bounds: { xMin: 2.5, xMax: 3, yMin: 2.4, yMax: 2.9, zoom: 2 },
          zoomOffset: 0,
        },
        // Perturbation (its pipelines, block tree and reference-orbit path):
        // a deep dendrite tile.
        {
          originRe: "0",
          originIm: "1",
          bounds: { xMin: 2621, xMax: 2622, yMin: 2621, yMax: 2622, zoom: 12 },
          zoomOffset: 28,
        },
      ];
      for (const view of warmups) {
        const payload = {
          ...view,
          maxIterations: 200,
          power: 2,
          imageWidth: 200,
          imageHeight: 200,
          smoothColoring: true,
        };
        if (!gpuLane.covers(payload)) continue;
        try {
          await gpuLane.renderValues(payload);
        } catch (gpuError) {
          console.warn(
            "GPU lane warmup failed; tiles fall back per tile:",
            gpuError,
          );
        }
      }
      return "gpu";
    };

    const getGpuTile = async (params) => {
      const { values, minIter, maxIter, tier } =
        await gpuLane.renderValues(params);
      const image = wasm.recolor_tile(values, params.coloring);
      return {
        image,
        values: params.includeValues ? values : null,
        minIter,
        maxIter,
        tier,
        lane: "gpu",
      };
    };

    const getTile = async (params) => {
      if (gpuLane && gpuLane.usable && gpuLane.covers(params)) {
        try {
          return await getGpuTile(params);
        } catch (gpuError) {
          console.warn("GPU tile failed, rendering with wasm:", gpuError);
          if (!gpuLane.usable) gpuLane = null;
        }
      }
      return getWasmTile(params);
    };

    const getWasmTile = (params) => {
      const tile = computeTile(params);

      // Copy the fields out and free the wasm-bindgen struct; it is not
      // garbage collected.
      const result = {
        image: tile.image,
        values: params.includeValues ? tile.values : null,
        minIter: tile.min_iter >= 0 ? tile.min_iter : null,
        maxIter: tile.max_iter >= 0 ? tile.max_iter : null,
        // Precision tier that rendered this tile, for the diagnostics
        // overlay (issue #50).
        tier: tile.tier,
        lane: "wasm",
      };
      tile.free();
      return result;
    };

    // Julia set thumbnail for the parameter c under the cursor (issue #12).
    // Reuses the tile struct (image + stats), so it frees the wasm-bindgen
    // object the same way getTile does.
    const getJulia = (params) => {
      const tile = wasm.render_julia(params);
      const result = {
        image: tile.image,
        values: params.includeValues ? tile.values : null,
        minIter: tile.min_iter >= 0 ? tile.min_iter : null,
        maxIter: tile.max_iter >= 0 ? tile.max_iter : null,
        tier: tile.tier,
      };
      tile.free();
      return result;
    };

    const recolorTile = (params) =>
      wasm.recolor_tile(params.values, params.coloring);

    // Exterior distance estimate for a single point (issue #42): a dedicated
    // scalar loop in wasm that tracks the orbit derivative, far cheaper than a
    // one-pixel render. Returns complex-plane units, negative when the point
    // is inside the set.
    const distanceEstimate = (params) =>
      wasm.distance_estimate_at_point(params);

    // Period of the attracting cycle for a single in-set point (issue #39):
    // settles the orbit onto its cycle, then measures the cycle length.
    // Returns 0 when the point is not in the set (or no cycle is resolved).
    const period = (params) => wasm.period_at_point(params);

    // Exact center (nucleus) of the minibrot around a clicked point, found
    // by Newton's method in arbitrary precision. Returns { re, im, period }
    // or null when no minibrot center lies within the view.
    const minibrotNucleus = (params) => wasm.find_minibrot_nucleus(params);

    const optimiseImage = async (payload) => {
      await ensureOxipngInitialized();
      const result = optimiseST(
        new Uint8Array(payload.buffer),
        2,
        false,
        false,
      );
      return result.buffer;
    };

    expose(async (request) => {
      switch (request.type) {
        case "calculate":
          return await getTile(request.payload);
        case "configureLane":
          return await configureLane(request.payload);
        case "julia":
          return getJulia(request.payload);
        case "distanceEstimate":
          return distanceEstimate(request.payload);
        case "period":
          return period(request.payload);
        case "minibrotNucleus":
          return minibrotNucleus(request.payload);
        case "recolor":
          return recolorTile(request.payload);
        case "optimise":
          return await optimiseImage(request.payload);
        case "warmupGeneral":
          return warmupGeneralKernel();
        case "warmupGeneralDirect":
          return warmupGeneralDirectKernel();
        case "warmupDeep":
          return warmupDeepKernel();
        case "warmupFloatExp":
          return warmupFloatExpKernel();
        default:
          throw new Error(`Unknown worker request type: ${request.type}`);
      }
    });
  })
  .catch((err) => {
    console.error("Error loading WASM module in worker:", err);
    expose(() => {
      throw new Error("Worker initialization failed");
    });
  });
