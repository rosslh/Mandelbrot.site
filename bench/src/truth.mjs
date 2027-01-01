// Sampled BigInt ground truth for a tile (Ross's 2026-11-17 directive, LOG
// entry of that date). Past the depth where the f64-direct anchor stops being
// the more precise side, output is judged against this instead of the anchor
// (reference.mjs).
//
// sampleTruth(payload, { samples, seed }) picks `samples` pixels uniformly
// WITHOUT replacement over the whole tile (escapers and interior alike, so
// GPU-interior flips are caught; gpu-truth.mjs's escaper-only sampling
// missed them), iterates each in BigInt fixed point on the exact linspace
// grid the wasm and GPU lanes render (offsets are exact f64 values, the
// step is exact rational arithmetic), and returns [{ pixel, value }] with
// value = the smoothed escape value exactly as lib.rs smoothed_escape_value
// defines it (Infinity = never escaped within the budget).
//
// The iteration is exact w.r.t. a truncated fixed-point map with
// zoom + 160 fraction bits. Interior shortcuts used here are exact for that
// map: the closed-form main cardioid / period-2 bulb tests (such points
// never escape), and Brent cycle detection on exact state equality (a
// recurring state of a deterministic map recurs forever).
//
// The work fans out over worker threads, and results are cached under
// bench/results/truth-cache (machine-local, gitignored): truth depends only
// on the geometry, budget, smoothing flag, sample count and seed.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";

const here = fileURLToPath(import.meta.url);
const benchDir = resolve(dirname(here), "..");
const cacheDir = join(benchDir, "results", "truth-cache");
// Bump when the iteration, the interior shortcuts, the margins or the
// sampler change, so stale cache entries are not reused.
const TRUTH_VERSION = 2;
// The cache key includes EXTRA_BITS only when it differs from the default.
const EXTRA_BITS = Number(process.env.TRUTH_EXTRA_BITS ?? 160);

// Exact f64 -> BigInt fixed point with `bits` fraction bits (truncating
// toward zero only below 2^-bits, which the bit budget makes irrelevant).
function f64ToFixed(x, bits) {
  if (x === 0) return 0n;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const sign = hi >>> 31 ? -1n : 1n;
  const exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e = exp - 1075;
  if (exp === 0) e = -1074;
  else mant |= 1n << 52n;
  const shift = BigInt(e + bits);
  return sign * (shift >= 0n ? mant << shift : mant >> -shift);
}

function decToFixed(text, bits) {
  let s = String(text).trim();
  let neg = false;
  if (s[0] === "-") {
    neg = true;
    s = s.slice(1);
  } else if (s[0] === "+") s = s.slice(1);
  let exp10 = 0;
  const e = s.search(/e/i);
  if (e >= 0) {
    exp10 = Number(s.slice(e + 1));
    s = s.slice(0, e);
  }
  const [w, f = ""] = s.split(".");
  const scale = f.length - exp10;
  const digits = BigInt((w || "0") + f);
  const v =
    scale >= 0
      ? (digits << BigInt(bits)) / 10n ** BigInt(scale)
      : (digits * 10n ** BigInt(-scale)) << BigInt(bits);
  return neg ? -v : v;
}

// Pixel geometry of a tile payload (normalize.mjs caseToWasmArgs shape),
// identical to wasm's PerturbedFrame / direct linspace.
export function frame(payload) {
  const zoom = payload.bounds.zoom + payload.zoomOffset;
  const bits = zoom + EXTRA_BITS;
  const tileOffset = (v, tz) => v * (200 / 128) * 2 ** -(tz - 2) - 4;
  const b = payload.bounds;
  return {
    bits,
    width: payload.imageWidth,
    height: payload.imageHeight,
    xMin: f64ToFixed(tileOffset(b.xMin, b.zoom), bits),
    xMax: f64ToFixed(tileOffset(b.xMax, b.zoom), bits),
    yMin: f64ToFixed(-tileOffset(b.yMin, b.zoom), bits),
    yMax: f64ToFixed(-tileOffset(b.yMax, b.zoom), bits),
    zoomOffset: BigInt(payload.zoomOffset),
    originRe: decToFixed(payload.originRe, bits),
    originIm: decToFixed(payload.originIm, bits),
    maxIterations: payload.iterations,
    smooth: payload.smoothColoring !== false,
    exponent: payload.exponent ?? 2,
  };
}

// (re + i im)^exponent in fixed point, by square and multiply.
function complexPower(re, im, exponent, B) {
  let [r, i] = [re, im];
  for (let bit = 1 << (30 - Math.clz32(exponent)); bit > 0; bit >>= 1) {
    [r, i] = [(r * r - i * i) >> B, (2n * r * i) >> B];
    if (exponent & bit)
      [r, i] = [(r * re - i * im) >> B, (r * im + i * re) >> B];
  }
  return [r, i];
}

export function truthForPixel(f, pixel) {
  const B = BigInt(f.bits);
  const W = f.width;
  const H = f.height;
  const col = BigInt(pixel % W);
  const row = BigInt(Math.floor(pixel / W));
  const cr =
    f.originRe +
    ((f.xMin + ((f.xMax - f.xMin) * col) / BigInt(W - 1)) >> f.zoomOffset);
  const ci =
    f.originIm +
    ((f.yMin + ((f.yMax - f.yMin) * row) / BigInt(H - 1)) >> f.zoomOffset);
  const toNum = (x) => Number(x >> (B - 52n)) * 2 ** -52;

  // Closed-form interior: main cardioid and period-2 bulb. f64 decides these
  // only with an absolute margin far above its rounding error (~1e-16), so a
  // pixel near either boundary (cusp and needle views) iterates instead.
  if (f.exponent === 2) {
    const x = toNum(cr);
    const y = toNum(ci);
    const q = (x - 0.25) * (x - 0.25) + y * y;
    if (q * (q + (x - 0.25)) < 0.25 * y * y - 1e-12) return Infinity;
    if ((x + 1) * (x + 1) + y * y < 0.0625 - 1e-12) return Infinity;
  }

  const nine = 9n << B;
  let zr = cr;
  let zi = ci;
  let i = 0;
  // Brent: compare against a saved state, re-saving at powers of two.
  let savedR = zr;
  let savedI = zi;
  let power = 1;
  let lam = 0;
  const maxIt = f.maxIterations;
  while (i < maxIt) {
    const zr2 = (zr * zr) >> B;
    const zi2 = (zi * zi) >> B;
    if (zr2 + zi2 >= nine) break;
    if (f.exponent === 2) {
      const zri = (zr * zi) >> B;
      zr = zr2 - zi2 + cr;
      zi = 2n * zri + ci;
    } else {
      const [pr, pi] = complexPower(zr, zi, f.exponent, B);
      zr = pr + cr;
      zi = pi + ci;
    }
    i++;
    if (zr === savedR && zi === savedI) return Infinity;
    if (++lam === power) {
      savedR = zr;
      savedI = zi;
      power *= 2;
      lam = 0;
    }
  }
  if (i >= maxIt) return Infinity;
  if (!f.smooth) return i;
  return (
    i -
    Math.log(Math.log(Math.hypot(toNum(zr), toNum(zi))) / Math.log(3)) /
      Math.log(f.exponent)
  );
}

// Seeded uniform sample without replacement (partial Fisher-Yates).
function samplePixels(total, samples, seedText) {
  const hash = createHash("sha256").update(seedText).digest();
  let state = hash.readUInt32LE(0);
  const rng = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const n = Math.min(samples, total);
  const swapped = new Map();
  const picks = [];
  for (let k = 0; k < n; k++) {
    const j = k + Math.floor(rng() * (total - k));
    const vj = swapped.get(j) ?? j;
    const vk = swapped.get(k) ?? k;
    swapped.set(j, vk);
    picks.push(vj);
  }
  return picks.sort((a, b) => a - b);
}

function cacheKey(payload, samples, seed, extraBits = EXTRA_BITS) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        v: TRUTH_VERSION,
        re: payload.originRe,
        im: payload.originIm,
        bounds: payload.bounds,
        zo: payload.zoomOffset,
        it: payload.iterations,
        w: payload.imageWidth,
        h: payload.imageHeight,
        smooth: payload.smoothColoring !== false,
        ...((payload.exponent ?? 2) !== 2 && { exponent: payload.exponent }),
        samples,
        seed,
        ...(extraBits !== 160 ? { extraBits } : {}),
      }),
    )
    .digest("hex")
    .slice(0, 24);
}

/** Exact values of the given pixels, as { pixel, value } in pixel order,
 * computed on all but one core. Not cached. */
export async function truthForPixels(payload, pixels) {
  if (
    !(Number.isInteger(payload.exponent ?? 2) && (payload.exponent ?? 2) >= 2)
  )
    throw new Error(
      `truth needs a whole exponent from 2, got ${payload.exponent}`,
    );
  const threads = Math.max(1, availableParallelism() - 1);
  // Interleave so heavy and light pixels spread across threads.
  const chunks = Array.from({ length: threads }, () => []);
  pixels.forEach((p, k) => chunks[k % threads].push(p));
  const parts = await Promise.all(
    chunks
      .filter((c) => c.length > 0)
      .map(
        (chunk) =>
          new Promise((resolvePart, reject) => {
            const worker = new Worker(here, {
              workerData: { truthJob: true, payload, pixels: chunk },
            });
            let answered = false;
            worker.once("message", (rows) => {
              answered = true;
              resolvePart(rows);
            });
            worker.once("error", reject);
            // A worker that dies without answering (OOM, resource limit)
            // would otherwise leave the run hanging.
            worker.once("exit", (code) => {
              if (!answered)
                reject(
                  new Error(`truth worker exited (${code}) without a result`),
                );
            });
          }),
      ),
  );
  const rows = parts.flat().sort((a, b) => a.pixel - b.pixel);
  if (rows.length !== pixels.length)
    throw new Error(`truth: ${rows.length} rows for ${pixels.length} pixels`);
  return rows;
}

export async function sampleTruth(
  payload,
  { samples = Infinity, seed = "truth" } = {},
) {
  const total = payload.imageWidth * payload.imageHeight;
  // Whole tile ("all") or a positive integer sample; anything else (NaN, 0,
  // negative) would sample nothing and pass every axis.
  if (!(samples === Infinity || (Number.isInteger(samples) && samples > 0)))
    throw new Error(
      `truth tier: samples must be a positive integer or all, got ${samples}`,
    );
  samples = samples >= total ? "all" : samples;
  const key = cacheKey(payload, samples, seed);
  const path = join(cacheDir, `${key}.json`);
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, "utf8")).map(([pixel, value]) => ({
      pixel,
      value: value === null ? Infinity : value,
    }));
  }
  // The pick depends on the view, not the precision, so precision checks
  // compare the same pixels.
  const pixels = samplePixels(
    total,
    samples === "all" ? total : samples,
    `${seed}|${cacheKey(payload, samples, seed, 160)}`,
  );
  const rows = await truthForPixels(payload, pixels);
  mkdirSync(cacheDir, { recursive: true });
  // Write then rename, so an interrupted run never leaves a partial file.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    temp,
    JSON.stringify(
      rows.map((r) => [r.pixel, Number.isFinite(r.value) ? r.value : null]),
    ),
  );
  renameSync(temp, path);
  return rows;
}

if (!isMainThread && workerData?.truthJob) {
  const f = frame(workerData.payload);
  parentPort.postMessage(
    workerData.pixels.map((pixel) => ({
      pixel,
      value: truthForPixel(f, pixel),
    })),
  );
}
