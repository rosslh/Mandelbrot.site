// CPU emulation of perturbation arithmetic, judged against BigInt truth
// (LOG 2026-11-18). It replays the G3 prototype's step (bench/page/
// gpu-perturb.js: reference orbit at the view origin, dz' = (2Z + dz)dz + dc,
// z = Z_{n+1} + dz, rebase when the orbit runs out or |z| < |dz|) on every
// pixel of a tile, choosing per operation whether it is rounded to f32 or
// kept in f64, and reports the sign balance and exact share against
// src/truth.mjs. This isolates which rounding causes a systematic shift,
// without a GPU and without the shader compiler's reassociation.
//
//   node src/perturb-emulate.mjs (--case <corpus id> | --view re,im,zoom,iterations) <mode>
//
// Modes (comma-separated flags):
//   f64     every operation in f64 (the perturbation algorithm in double
//           precision, i.e. what the wasm pf64 lane computes in principle)
//   f32     every operation rounded to f32, the orbit kept in f64
//   gpu     the prototype's default kernel exactly: orbit as f32 hi + lo,
//           t = 2Z_hi + (2Z_lo + dz), z = Z_hi + dz
//   split   the prototype's split kernel: dz' = 2Z_hi dz + ((2Z_lo + dz) dz + dc)
//   split,abfirst   the same with (a + b) + dc, the order Metal reassociates to
//   margin  (with gpu or split) the escape test as m_n + dz.(2Z_n + dz) >= 0,
//           m_n = |Z_n|^2 - R^2 from the BigInt orbit rounded to f32, taken
//           before the rebase, instead of |Z_n + dz|^2 >= R^2 on the rounded z
//           (LOG 2026-11-20); the kernel's order, and its rounded-z test at a
//           rebase where |dz| > |Z_n|
//   zlo     (with gpu or split) the final z used for smoothing as
//           Z_hi + (Z_lo + dz) instead of Z_hi + dz; zexact takes it in f64
//   rebaselo  (with gpu or split) rebase dz onto Z_hi + (Z_lo + dz) instead
//           of the rounded z = Z_hi + dz, which drops Z_lo for every pixel
//           rebasing at that orbit index; rebase64 takes Z + dz in f64
//   centre  the reference orbit at the tile's centre instead of the view
//           origin (the client's rule for tiles outside the origin's own)
//   jit=A:B moves the centre reference by (A, B)/256 of a tile
//   noise   null model: the f64 algorithm with independent, unbiased
//           relative noise of +-2^-24 on each new delta (seed=N picks the
//           stream). Its sign balance shows how far an error with no bias
//           at all strays from 0 on a view, against the tier's 4 sqrt(n)
//   --far K moves the reference origin K tiles left and up of the tile while
//   the tile keeps rendering the same region of the plane (exact: the shift
//   is dyadic), so |dc| grows to about K tile widths: the case of a user who
//   panned or zoomed far from the view the origin was set at.
//   With f32, any of t64 (multiplier), mul64 (products), dz64 (the dz sum),
//   dc64 (pixel offsets) or z64 (z = Z + dz) keeps that operation in f64.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { caseToWasmArgs, shiftOrigin } from "./normalize.mjs";
import { frame, sampleTruth } from "./truth.mjs";

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = { case: null, view: null, mode: "f64", far: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--case") opts.case = argv[++i];
    else if (arg === "--view") opts.view = argv[++i];
    else if (arg === "--far") opts.far = Number(argv[++i]);
    else opts.mode = arg;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const corpus = JSON.parse(
    readFileSync(join(benchDir, "corpus", "corpus.json"), "utf8"),
  );
  let benchCase = opts.case
    ? corpus.cases.find((c) => c.id === opts.case)
    : null;
  if (!benchCase && opts.view) {
    const [re, im, zoom, iterations] = opts.view.split(",");
    benchCase = {
      id: "view",
      re,
      im,
      zoom: Number(zoom),
      iterations: Number(iterations),
    };
  }
  if (!benchCase)
    throw new Error("pass --case <id> or --view re,im,zoom,iterations");
  const flags = new Set(opts.mode.split(","));
  const F = Math.fround;
  const I = (x) => x;
  const R = flags.has("f64") || flags.has("noise") ? I : F;
  const Rdc = flags.has("dc64") ? I : R;
  const Rz = flags.has("z64") ? I : R;
  const Rm = flags.has("mul64") ? I : R;
  const Rt = flags.has("t64") ? I : R;
  const Rd = flags.has("dz64") ? I : R;

  const [payload] = caseToWasmArgs(benchCase, corpus.defaults);
  if (opts.far) shiftOrigin(payload, opts.far);
  const f = frame(payload);
  const B = BigInt(f.bits);
  // jit=A:B moves the `centre` reference by (A, B)/256 of a tile (dyadic, so
  // exact in fixed point and in f64): the same pixels and the same truth,
  // but a different f32 rounding pattern.
  const jitFlag = [...flags].find((x) => x.startsWith("jit="));
  const [jitA, jitB] = jitFlag
    ? jitFlag.slice(4).split(":").map((x) => BigInt(x))
    : [0n, 0n];
  const toNumber = (x) => Number(x >> (B - 60n)) * 2 ** -60;
  // Reference orbit at the origin, Z_0 = 0, until it escapes.
  const orbit = [[0, 0]];
  // |Z_n|^2 - R^2 per orbit entry, from the BigInt orbit (the `margin` flag).
  const margins = [-9];
  {
    let zr = f.originRe;
    let zi = f.originIm;
    if (flags.has("centre")) {
      zr += ((f.xMin + f.xMax) / 2n + ((f.xMax - f.xMin) * jitA) / 256n) >> f.zoomOffset;
      zi += ((f.yMin + f.yMax) / 2n + ((f.yMax - f.yMin) * jitB) / 256n) >> f.zoomOffset;
    }
    const cRe = zr;
    const cIm = zi;
    for (;;) {
      const r = toNumber(zr);
      const i = toNumber(zi);
      orbit.push([r, i]);
      const a = (zr * zr) >> B;
      const b = (zi * zi) >> B;
      margins.push(toNumber(a + b - (9n << B)));
      if (r * r + i * i > 9 || orbit.length > payload.iterations + 2) break;
      const ab = (zr * zi) >> B;
      zr = a - b + cRe;
      zi = 2n * ab + cIm;
    }
  }
  const last = orbit.length - 1;
  const W = payload.imageWidth;
  const scale = 2 ** -payload.zoomOffset;
  const tileOffset = (v, tz) => v * (200 / 128) * 2 ** -(tz - 2) - 4;
  const bounds = payload.bounds;
  const xMin = tileOffset(bounds.xMin, bounds.zoom);
  const xMax = tileOffset(bounds.xMax, bounds.zoom);
  const yMin = -tileOffset(bounds.yMin, bounds.zoom);
  const yMax = -tileOffset(bounds.yMax, bounds.zoom);
  const columnStep = (xMax - xMin) / (W - 1);
  const rowStep = (yMax - yMin) / (payload.imageHeight - 1);
  const noise = flags.has("noise");
  const seedFlag = [...flags].find((x) => x.startsWith("seed="));
  let seedState = seedFlag ? Number(seedFlag.slice(5)) >>> 0 : 1;
  // mulberry32
  const rand = () => {
    seedState = (seedState + 0x6d2b79f5) >>> 0;
    let t = seedState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const kernel = flags.has("gpu")
    ? "gpu"
    : flags.has("split")
      ? "split"
      : "generic";

  // The `centre` flag: the reference at the tile's centre (gpuPerturb.js
  // referenceBlock 1 away from the origin's tile), pixel offsets from it.
  const xc = flags.has("centre")
    ? (xMin + xMax) / 2 + ((xMax - xMin) * Number(jitA)) / 256
    : 0;
  const yc = flags.has("centre")
    ? (yMin + yMax) / 2 + ((yMax - yMin) * Number(jitB)) / 256
    : 0;
  const render = (pixel) => {
    const dcr = Rdc((xMin + columnStep * (pixel % W) - xc) * scale);
    const dci = Rdc((yMin + rowStep * Math.floor(pixel / W) - yc) * scale);
    let n = 0;
    let dr = 0;
    let di = 0;
    let zr = 0;
    let zi = 0;
    let i = 0;
    let escaped = false;
    const margin = flags.has("margin");
    const step = () => {
      const [Zr, Zi] = orbit[n];
      const hr = F(Zr);
      const hi = F(Zi);
      const lr = F(Zr - hr);
      const li = F(Zi - hi);
      let nr;
      let ni;
      if (kernel === "gpu") {
        const tr = F(2 * hr + F(2 * lr + dr));
        const ti = F(2 * hi + F(2 * li + di));
        nr = F(F(F(tr * dr) - F(ti * di)) + dcr);
        ni = F(F(F(tr * di) + F(ti * dr)) + dci);
      } else if (kernel === "split") {
        // sa64/sb64/su64/sbc64/ssum64 keep one stage of the split step
        // in f64: a = 2 Z_hi dz, b = u dz, u = 2 Z_lo + dz, b + dc, a + (b + dc).
        const Fu = flags.has("su64") ? I : F;
        const Fa = flags.has("sa64") ? I : F;
        const Fb = flags.has("sb64") ? I : F;
        const Fbc = flags.has("sbc64") ? I : F;
        const Fs = flags.has("ssum64") ? I : F;
        const ur = Fu(2 * lr + dr);
        const ui = Fu(2 * li + di);
        const ar = Fa(Fa(2 * hr * dr) - Fa(2 * hi * di));
        const ai = Fa(Fa(2 * hr * di) + Fa(2 * hi * dr));
        const br = Fb(Fb(ur * dr) - Fb(ui * di));
        const bi = Fb(Fb(ur * di) + Fb(ui * dr));
        if (flags.has("abfirst")) {
          nr = F(F(ar + br) + dcr);
          ni = F(F(ai + bi) + dci);
        } else {
          nr = Fs(ar + Fbc(br + dcr));
          ni = Fs(ai + Fbc(bi + dci));
        }
      } else {
        const tr = Rt(2 * Zr + dr);
        const ti = Rt(2 * Zi + di);
        nr = Rd(Rm(Rm(tr * dr) - Rm(ti * di)) + dcr);
        ni = Rd(Rm(Rm(tr * di) + Rm(ti * dr)) + dci);
      }
      if (noise) {
        // Null model: unbiased, independent relative noise of f32 size on
        // each new delta (see the `noise` flag).
        nr *= 1 + 2 ** -24 * (2 * rand() - 1);
        ni *= 1 + 2 ** -24 * (2 * rand() - 1);
      }
      dr = nr;
      di = ni;
      n++;
      const [Yr, Yi] = orbit[n];
      if (kernel === "generic") {
        zr = Rz(Yr + dr);
        zi = Rz(Yi + di);
      } else {
        zr = F(F(Yr) + dr);
        zi = F(F(Yi) + di);
      }
      escaped = margin
        ? F(
            F(margins[n]) +
              F(F(F(F(2 * F(Yr)) + dr) * dr) + F(F(F(2 * F(Yi)) + di) * di)),
          ) >= 0
        : zr * zr + zi * zi >= 9;
      if (n === last || zr * zr + zi * zi < dr * dr + di * di) {
        if (margin && dr * dr + di * di > F(Yr) * F(Yr) + F(Yi) * F(Yi))
          escaped = F(F(zr * zr) + F(zi * zi)) >= 9;
        if (flags.has("rebaselo")) {
          // Rebase onto Z_hi + (Z_lo + dz) rather than the rounded z = Z_hi + dz.
          dr = F(F(Yr) + F(F(Yr - F(Yr)) + dr));
          di = F(F(Yi) + F(F(Yi - F(Yi)) + di));
        } else if (flags.has("rebase64")) {
          dr = Yr + dr;
          di = Yi + di;
        } else {
          dr = zr;
          di = zi;
        }
        n = 0;
      }
    };
    step(); // the uncounted first step (z = c)
    while (!escaped && i < payload.iterations) {
      i++;
      step();
    }
    if (i >= payload.iterations) return Infinity;
    if (!payload.smoothColoring) return i;
    if (flags.has("zlo") || flags.has("zexact")) {
      // The final z for smoothing only: with Z_lo (hi + (lo + dz), f32), or
      // exact (Z + dz in f64); the loop's own z (hi + dz) is unchanged.
      const [Yr, Yi] = orbit[n];
      if (flags.has("zexact")) {
        zr = Yr + dr;
        zi = Yi + di;
      } else {
        zr = F(F(Yr) + F(F(Yr - F(Yr)) + dr));
        zi = F(F(Yi) + F(F(Yi - F(Yi)) + di));
      }
    }
    return i - Math.log(Math.log(Math.hypot(zr, zi)) / Math.log(3)) / Math.LN2;
  };

  const truthConfig = JSON.parse(
    readFileSync(join(benchDir, "truth.json"), "utf8"),
  );
  const rows = await sampleTruth(payload, {
    samples: Infinity,
    seed: truthConfig.seed,
  });
  let pos = 0;
  let neg = 0;
  let exact = 0;
  let moved = 0;
  let common = 0;
  let toInterior = 0;
  let toEscaper = 0;
  // Sign counts over |delta| > 1e-3 iteration only (visible-scale deltas).
  let posBig = 0;
  let negBig = 0;
  // Block sign test: 20x20 px blocks voting by their net delta sign.
  const blockNet = new Map();
  for (const row of rows) {
    const v = Math.fround(render(row.pixel));
    if (!Number.isFinite(row.value)) {
      if (Number.isFinite(v)) toEscaper++;
      continue;
    }
    if (!Number.isFinite(v)) {
      toInterior++;
      continue;
    }
    const t = Math.fround(row.value);
    common++;
    if (v === t) exact++;
    else if (v > t) pos++;
    else neg++;
    if (Math.floor(v) !== Math.floor(t)) moved++;
    {
      const bx = Math.floor((row.pixel % W) / 20);
      const by = Math.floor(Math.floor(row.pixel / W) / 20);
      const k = by * 1000 + bx;
      blockNet.set(k, (blockNet.get(k) ?? 0) + Math.sign(v - t));
    }
    if (v - t > 1e-3) posBig++;
    else if (t - v > 1e-3) negBig++;
  }
  function blockSummary() {
    let bp = 0;
    let bn = 0;
    for (const net of blockNet.values()) {
      if (net > 0) bp++;
      else if (net < 0) bn++;
    }
    const bad = Math.abs(bp - bn) > Math.max(8, 4 * Math.sqrt(bp + bn));
    return `blocks +${bp}/-${bn} (${bad ? "FAIL" : "ok"})`;
  }
  console.log(
    `${benchCase.id} [${opts.mode}]: ${common} common escapers, exact ${exact}, ` +
      `signs +${pos}/-${neg}, counts moved ${moved}, ` +
      `flips →int ${toInterior} →esc ${toEscaper} (orbit length ${orbit.length}), ` +
      `sign z ${((pos - neg) / Math.sqrt(Math.max(1, pos + neg))).toFixed(1)}σ ` +
      `(${Math.abs(pos - neg) > Math.max(16, 4 * Math.sqrt(pos + neg)) ? "FAIL" : "ok"} vs max(16, 4√n)); ` +
      `|Δ|>1e-3: +${posBig}/-${negBig} ` +
      `(${Math.abs(posBig - negBig) > Math.max(16, 4 * Math.sqrt(posBig + negBig)) ? "FAIL" : "ok"}); ` +
      blockSummary(),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
