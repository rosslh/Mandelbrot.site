// Output check for the GPU renderer's kernel: does any tile it draws look
// different from the reference? Loads the kernel (client/js/gpu.js) straight
// into the bench page, renders corpus cases with it, and judges them like
// pixel-check judges a wasm build (perceptual.mjs, reference.mjs). Also an A/A
// check: two renders of a case must be byte-identical on this machine, or the
// check cannot tell a kernel change from GPU nondeterminism.
//
//   node src/gpu-check.mjs [--corpus corpus/corpus.json] [--filter <s>]
//     [--force] [--json <out.json>] [--holdout N [--seed S]]
//     [--module <url>] [--lane-options <json>] [--min-zoom Z] [--max-zoom Z]
//     [--reference auto|anchor|truth] [--variant baseline] [--far K]
//
// By default only cases the lane covers (gpuLimit) are judged; the rest are
// listed as skipped. --force renders every exponent-2 case regardless of the
// coverage limits, which is how a limit is measured before it moves. Cases
// outside coverage are judged and counted but never fail the run, unless the
// GPU throws or renders them differently twice.
//
// --variant names the wasm build (src/build.mjs) that colors the pictures. It
// is judged beside the GPU, which shows whether a view is hard for the CPU
// too, and never fails the run. Build it from the current code. The per-tile
// times recorded in --json are single tiles on an unmanaged machine: rough.
//
// --holdout N replaces the corpus with a fresh sample of N real views from
// the events export (events_rows.csv at the repo root) that the corpus does
// not contain: the anti-overfitting gate for the lane's cutoff. The seed
// defaults to today's date, like validate.mjs. --min-zoom/--max-zoom bound the
// holdout's zoom range (default 0..31), and the corpus's when given without
// --holdout.
//
// --module swaps the lane module for another with the same interface
// (createGpuLane, gpuLimit), served from the repo root: a bench-only
// prototype kernel such as /bench/page/gpu-perturb.js is checked the same way
// the shipped lane is. --lane-options passes a JSON object to the module's
// createGpuLane (e.g. '{"mariani":[20],"leafPeriodicity":0}').
//
// --far K moves each case's view origin K tiles left and up of the tile
// while the tile renders the same region (normalize.mjs shiftOrigin; exact,
// the shift is dyadic): the case of a tile panned or zoomed K tiles away
// from the origin the view was set at. Coverage is unchanged by the shift
// (the lane does not route by distance; it re-references instead).
//
// Exit 1 when a judged case fails, or when no hardware adapter is present.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isHardwareWebGPU, probeGpu } from "./gpu-probe.mjs";
import {
  candidateKeyFor,
  extractCandidates,
  fnv1a,
  loadRows,
} from "./ingest.mjs";
import { measureDrift } from "./drift.mjs";
import { loadMathsInPage } from "./maths.mjs";
import { caseToWasmArgs, payloadArgs, shiftOrigin } from "./normalize.mjs";
import { describeVerdict, judgeOutput } from "./output-check.mjs";
import {
  decodeFloats,
  readAnchor,
  REFERENCES,
  spacingLog2,
} from "./reference.mjs";
import { startSession } from "./session.mjs";

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    corpus: join(benchDir, "corpus", "corpus.json"),
    filter: null,
    force: false,
    json: null,
    holdout: 0,
    seed: new Date().toISOString().slice(0, 10),
    module: "/client/js/gpu.js",
    laneOptions: {},
    minZoom: 0,
    maxZoom: 31,
    reference: "auto",
    far: 0,
    variant: "baseline",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--corpus") opts.corpus = resolve(argv[++i]);
    else if (arg === "--filter") opts.filter = argv[++i];
    else if (arg === "--force") opts.force = true;
    else if (arg === "--json") opts.json = resolve(argv[++i]);
    else if (arg === "--holdout") opts.holdout = Number(argv[++i]);
    else if (arg === "--seed") opts.seed = argv[++i];
    else if (arg === "--module") opts.module = argv[++i];
    else if (arg === "--lane-options") opts.laneOptions = JSON.parse(argv[++i]);
    else if (arg === "--min-zoom") {
      opts.minZoom = Number(argv[++i]);
      opts.minZoomSet = true;
    } else if (arg === "--max-zoom") {
      opts.maxZoom = Number(argv[++i]);
      opts.maxZoomSet = true;
    } else if (arg === "--reference") opts.reference = argv[++i];
    else if (arg === "--variant") opts.variant = argv[++i];
    else if (arg === "--far") {
      opts.far = Number(argv[++i]);
      if (!Number.isInteger(opts.far) || opts.far < 0)
        throw new Error("--far must be a non-negative integer");
    } else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!REFERENCES.includes(opts.reference))
    throw new Error(`--reference must be one of ${REFERENCES.join(", ")}`);
  return opts;
}

// Seeded shuffle (mulberry32 over an FNV-hashed seed) of the export's
// exponent-2 views; the lane's coverage check happens per case later, so
// this over-samples shallow-enough views and keeps the first N.
function holdoutCases(opts, corpusCases) {
  const repoDir = resolve(benchDir, "..");
  const { candidates } = extractCandidates(
    loadRows(join(repoDir, "events_rows.csv")),
  );
  const corpusKeys = new Set(
    corpusCases.map((row) =>
      candidateKeyFor({ ...row, exponent: row.overrides?.exponent ?? 2 }),
    ),
  );
  // By default over-sample to effective zoom 31 (2^-36 at 200px tiles),
  // deeper than the lane covers today, so --force holdouts also probe past
  // the cutoff.
  const pool = candidates.filter(
    (c) =>
      c.exponent === 2 &&
      c.zoom >= opts.minZoom &&
      c.zoom <= opts.maxZoom &&
      !corpusKeys.has(c.key),
  );
  let state = parseInt(fnv1a(`gpu-${opts.seed}`), 16) >>> 0;
  const rng = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  console.log(
    `Holdout: ${opts.holdout} of ${pool.length} uncovered-by-corpus export views (seed "${opts.seed}")`,
  );
  return pool
    .slice(0, opts.holdout)
    .map((pick) => ({
      id: `hold-z${pick.zoom}-${fnv1a(pick.key)}`,
      re: pick.re,
      im: pick.im,
      zoom: pick.zoom,
      iterations: pick.iterations,
    }))
    .sort((a, b) => a.zoom - b.zoom || a.id.localeCompare(b.id));
}

// The worker's tile payload for a corpus case (the shape gpu.js reads).
function gpuPayload(payload) {
  return {
    originRe: payload.originRe,
    originIm: payload.originIm,
    bounds: payload.bounds,
    zoomOffset: payload.zoomOffset,
    maxIterations: payload.iterations,
    power: payload.exponent,
    imageWidth: payload.imageWidth,
    imageHeight: payload.imageHeight,
    smoothColoring: payload.smoothColoring,
    coloring: {},
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const corpus = JSON.parse(readFileSync(opts.corpus, "utf8"));
  let cases = corpus.cases;
  if (opts.holdout > 0) cases = holdoutCases(opts, corpus.cases);
  else if (opts.minZoomSet || opts.maxZoomSet) {
    // The holdout's default max (31) does not apply to the corpus.
    const max = opts.maxZoomSet ? opts.maxZoom : Infinity;
    cases = cases.filter((c) => c.zoom >= opts.minZoom && c.zoom <= max);
  }
  if (opts.filter) cases = cases.filter((c) => c.id.includes(opts.filter));

  const anchor = readAnchor();
  const session = await startSession([anchor.variant, opts.variant]);
  const results = [];
  let failed = 0;
  // Outside coverage only: a render that threw or was not repeatable.
  let broken = 0;
  try {
    const report = await probeGpu(session.browser);
    if (!isHardwareWebGPU(report)) {
      throw new Error("No hardware WebGPU adapter; see node src/gpu-probe.mjs");
    }
    await loadMathsInPage(session.page);
    await session.page.evaluate(
      async (moduleUrl, laneOptions) => {
        const module = await import(moduleUrl);
        window.gpuModule = module;
        window.gpuLane = await module.createGpuLane({
          ...laneOptions,
          maths: window.maths,
        });
        const toBase64 = (values) => {
          const bytes = new Uint8Array(
            values.buffer,
            values.byteOffset,
            values.byteLength,
          );
          let binary = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          return btoa(binary);
        };
        window.getGpuValues = async (payload) =>
          toBase64((await window.gpuLane.renderValues(payload)).values);
        window.timed = async (render) => {
          const start = performance.now();
          const values = await render();
          return { values, ms: performance.now() - start };
        };
      },
      opts.module,
      opts.laneOptions,
    );

    console.log(
      `GPU lane against ${opts.reference === "auto" ? "the anchor or truth, by depth" : opts.reference}, ` +
        `${opts.force ? "all exponent-2 cases (--force)" : "covered cases only"}\n`,
    );
    for (const benchCase of cases) {
      let [payload, args] = caseToWasmArgs(benchCase, corpus.defaults);
      if (opts.far) {
        shiftOrigin(payload, opts.far);
        args = payloadArgs(payload);
      }
      const request = gpuPayload(payload);
      const covered = await session.page.evaluate(
        (p) => window.gpuModule.gpuLimit(p, window.maths) === null,
        request,
      );
      if (!covered && !(opts.force && request.power === 2)) {
        console.log(`${benchCase.id}: skipped (not covered)`);
        results.push({
          id: benchCase.id,
          zoom: benchCase.zoom,
          covered,
          skipped: true,
        });
        continue;
      }
      // The first GPU render includes building the view's reference orbit.
      let gpuRenders;
      try {
        gpuRenders = await session.page.evaluate(
          async (p) => [
            await window.timed(() => window.getGpuValues(p)),
            await window.timed(() => window.getGpuValues(p)),
          ],
          request,
        );
      } catch (error) {
        if (covered) failed++;
        else broken++;
        console.log(`${benchCase.id}: GPU RENDER FAILED: ${error.message}`);
        results.push({
          id: benchCase.id,
          zoom: benchCase.zoom,
          iterations: benchCase.iterations,
          covered,
          pass: false,
          error: error.message,
        });
        continue;
      }
      const deterministic = gpuRenders[0].values === gpuRenders[1].values;
      const cpuRender = await session.page.evaluate(
        (a) => window.timed(() => window.getValues(1, a)),
        args,
      );
      const width = payload.imageWidth;
      const judge = async (base64) => {
        const values = decodeFloats(base64);
        const verdict = await judgeOutput(
          session.page,
          { anchor: 0, baseline: 1 },
          payload,
          values,
          { which: opts.reference },
        );
        return { verdict, values };
      };
      // What goes into --json: no pixel buffers.
      const summary = ({ verdict: { reference, ...rest }, values }) => ({
        ...rest,
        reference: reference.kind,
        drift: measureDrift(reference.values, values, width),
      });
      const gpu = await judge(gpuRenders[0].values);
      const cpu = await judge(cpuRender.values);
      const pass = gpu.verdict.pass && deterministic;
      if (!pass && covered) failed++;
      if (!deterministic && !covered) broken++;
      console.log(
        describeVerdict(benchCase.id, gpu.verdict, gpu.values, width) +
          `${deterministic ? "" : "\n    GPU A/A: NOT DETERMINISTIC"}` +
          `${covered ? "" : "\n    (outside coverage)"}`,
      );
      if (!cpu.verdict.pass)
        console.log(
          `    ${describeVerdict(`CPU (${opts.variant})`, cpu.verdict, cpu.values, width)}`,
        );
      results.push({
        id: benchCase.id,
        re: benchCase.re,
        im: benchCase.im,
        zoom: benchCase.zoom,
        iterations: benchCase.iterations,
        log2Spacing: spacingLog2(payload),
        covered,
        deterministic,
        pass,
        gpu: summary(gpu),
        cpu: summary(cpu),
        gpuMs: gpuRenders.map((r) => r.ms),
        cpuMs: cpuRender.ms,
      });
    }
  } finally {
    await session.close();
  }

  if (opts.json)
    writeFileSync(
      opts.json,
      JSON.stringify({ anchor: anchor.gitSha, results }, null, 2),
    );
  const judged = results.filter((r) => r.covered);
  console.log(
    `\n${judged.length - failed}/${judged.length} covered cases pass` +
      (opts.force
        ? `; outside coverage: ${results.filter((r) => !r.covered && !r.skipped && r.pass).length}/` +
          `${results.filter((r) => !r.covered && !r.skipped).length} pass`
        : ""),
  );
  if (judged.length === 0 && !opts.force) {
    console.error(
      "FAIL: no covered case was judged (filter, holdout or cutoff left nothing)",
    );
    process.exit(1);
  }
  process.exit(failed + broken > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
