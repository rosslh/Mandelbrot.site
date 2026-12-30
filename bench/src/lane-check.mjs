// Whole-view check for the GPU renderer: loads a built dist in Chrome, with
// all of the app's workers sharing the GPU as they do for users, and compares
// what each view looks like with the same view drawn by the CPU. gpu-check
// judges accuracy but renders one tile at a time, so it cannot see what goes
// wrong only when seven workers load the GPU at once (bench/LOG.md
// 2026-12-30). Used by the GPU ship gates: every renderer setting, the
// no-adapter case and every injected failure must draw every tile right.
//
// Usage: node src/lane-check.mjs <dist-variant> [--lane auto|gpu|wasm]
//          [--corpus <views.json> [--rounds 1] [--filter <s>]
//           | --z 5 --re -0.75 --im 0 --i 500]
//          [--expect gpu|wasm|mixed] [--no-gpu]
//          [--gpu-fail shader|start-hang|lost|render-hang|tile
//                      |drop-first|drop-classify|drop-middle|drop-last]
//
// --lane (default gpu) is the localhost-only override of the renderer setting
// (?lane, client/js/state/gpuPreference.ts). `--expect gpu` fails a view in
// which any tile was redrawn by the CPU, which includes every tile that lost
// a GPU job. The drop modes lose a GPU job in every tile but each worker's
// first, without an error: pass `--expect mixed`, and for drop-middle a view
// whose tiles take several jobs, such as --z 28 --re -0.6977273122174665
// --im -0.2589795459061861 --i 50000. The hang modes wait out a 15 s timeout.
//
// Fails (exit 1) when a tile is missing, a page error fired, --expect does not
// hold, or a view differs from the CPU's in structure: a 20 px block whose
// average color is more than MAX_BLOCK_DELTA away. The renderers round
// differently, so noisy areas differ pixel by pixel, but that averages out:
// over the 35 whole views of 2026-12-30 (z0-z45) the largest difference
// without a lost job was 14 and with lost jobs 61.
//
// The CPU is not the truth. Past about z50 its picture can be visibly wrong
// where the GPU's is right (LOG 2026-12-30), so when a deep view differs, let
// `gpu-check --reference truth` say which one is off.

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import { blockMeans, colorDistance } from "./colors.mjs";
import { startServer } from "./server.mjs";

const BLOCK = 20; // the kernel's own blocks (client/js/gpuPerturb.js BLOCK)
const MAX_BLOCK_DELTA = 20;
const TIMEOUT_MS = 240000;
const SETTLE_MS = 1500;

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const variant = argv[0];
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const noGpu = argv.includes("--no-gpu");
const lane = opt("lane", "gpu");
const gpuFail = opt("gpu-fail", null);
const expect = opt("expect", null);
const corpus = opt("corpus", null);
const rounds = Number(opt("rounds", 1));
if (!variant || variant.startsWith("--"))
  throw new Error("Usage: node src/lane-check.mjs <dist-variant> [options]");

const views = corpus
  ? JSON.parse(readFileSync(resolve(corpus), "utf8")).cases.filter((c) =>
      c.id.includes(opt("filter", "")),
    )
  : [
      {
        id: "view",
        re: opt("re", "-0.75"),
        im: opt("im", "0"),
        zoom: Number(opt("z", 5)),
        iterations: Number(opt("i", 500)),
      },
    ];
if (views.length === 0) throw new Error("No views match");

const server = await startServer({
  root: join(benchDir, "artifacts", variant, "dist"),
  crossOriginIsolate: false,
});
const chromeArgs = [
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  ...(process.env.CI ? ["--no-sandbox"] : []),
  ...(noGpu ? ["--disable-gpu"] : []),
];

// Loads a view and returns its tiles once they stop changing. Each load gets
// its own browser: puppeteer 24 can hand a late error from a closed page to an
// unrelated browser call, which crashed several long runs.
async function drawView(view, params) {
  const browser = await puppeteer.launch({ args: chromeArgs });
  try {
    return await drawTiles(await browser.newPage(), view, params);
  } finally {
    await browser.close();
  }
}

async function drawTiles(page, view, params) {
  await page.setViewport({ width: 1600, height: 900, deviceScaleFactor: 1 });
  // Worker exceptions and unhandled rejections never reach "pageerror"; Chrome
  // reports them as error-level console messages, which count as errors here
  // (except blocked off-localhost fetches, which every run makes).
  const errors = [];
  const warnings = new Set();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    // text() shows an Error passed to console.warn as "JSHandle@error".
    const args = message.args().map((arg) => arg.remoteObject());
    const text = (
      args.map((a) => a.value ?? a.description?.split("\n")[0]).join(" ") ||
      message.text()
    ).slice(0, 300);
    if (message.type() === "error" && !text.includes("ERR_NAME_NOT_RESOLVED")) {
      errors.push(text);
    } else if (message.type() === "warn" || message.type() === "warning") {
      warnings.add(text);
    }
  });
  const query = new URLSearchParams({
    re: view.re,
    im: view.im,
    z: String(view.zoom),
    i: String(view.iterations),
    ...params,
  });
  const started = Date.now();
  await page.goto(`http://127.0.0.1:${server.port}/?${query}`, {
    waitUntil: "load",
  });
  let last = null;
  let stableSince = Date.now();
  while (Date.now() - started < TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 100));
    const state = await page.evaluate(() => {
      const tiles = [...document.querySelectorAll(".leaflet-tile")];
      const lanes = {};
      for (const { classList, dataset } of tiles) {
        // Leaflet marks errored tiles loaded too; they carry no data-lane.
        const key = classList.contains("leaflet-tile-loaded")
          ? (dataset.lane ?? "none")
          : "missing";
        lanes[key] = (lanes[key] ?? 0) + 1;
      }
      return { total: tiles.length, lanes };
    });
    if (JSON.stringify(state) !== JSON.stringify(last)) {
      last = state;
      stableSince = Date.now();
    } else if (
      last.total > 0 &&
      !last.lanes.missing &&
      Date.now() - stableSince > SETTLE_MS
    ) {
      break;
    }
  }
  const elapsedMs = stableSince - started;
  // Pixels go through base64: puppeteer cannot return typed arrays.
  const tiles = await page.evaluate(() =>
    [...document.querySelectorAll("canvas.leaflet-tile")].map((canvas) => {
      const { data } = canvas
        .getContext("2d")
        .getImageData(0, 0, canvas.width, canvas.height);
      let bytes = "";
      for (let i = 0; i < data.length; i += 8192)
        bytes += String.fromCharCode(...data.subarray(i, i + 8192));
      return {
        position: canvas.style.transform,
        width: canvas.width,
        pixels: btoa(bytes),
      };
    }),
  );
  const blocks = new Map(
    tiles.map(({ position, width, pixels }) => [
      position,
      blockMeans(Buffer.from(pixels, "base64"), width, BLOCK),
    ]),
  );
  return { ...last, elapsedMs, blocks, errors, warnings: [...warnings] };
}

// The largest and the number of too large block differences between two views.
function compareViews(a, b) {
  let maxDelta = 0;
  let badBlocks = 0;
  for (const [position, blocks] of a.blocks) {
    const other = b.blocks.get(position);
    if (!other) return { maxDelta: Infinity, badBlocks: Infinity };
    blocks.forEach((color, i) => {
      const delta = colorDistance(color, other[i]);
      maxDelta = Math.max(maxDelta, delta);
      if (delta > MAX_BLOCK_DELTA) badBlocks++;
    });
  }
  // How much the first picture varies: near 0 it is a flat color, and the
  // comparison says little.
  const all = [...a.blocks.values()].flat();
  const contrast = Math.max(...all.map((c) => colorDistance(c, all[0])));
  return {
    maxDelta: Math.round(maxDelta * 10) / 10,
    badBlocks,
    contrast: Math.round(contrast),
  };
}

let failures = 0;
try {
  for (const view of views) {
    const cpu = await drawView(view, { lane: "wasm" });
    for (let round = 0; round < rounds; round++) {
      const got = await drawView(view, { lane, ...(gpuFail && { gpuFail }) });
      const diff = compareViews(cpu, got);
      const lanes = Object.keys(got.lanes);
      const errors = [...cpu.errors, ...got.errors];
      const problems = [
        got.total === 0 && "no tiles",
        (got.lanes.missing || cpu.lanes.missing) && "tiles missing",
        got.lanes.none && "tiles failed",
        errors.length > 0 && "page errors",
        diff.badBlocks > 0 && "differs from the CPU",
        (expect === "gpu" || expect === "wasm") &&
          (lanes.length !== 1 || lanes[0] !== expect) &&
          `not all ${expect}`,
        expect === "mixed" &&
          !(got.lanes.gpu && got.lanes.wasm) &&
          "not a mix of renderers",
      ].filter(Boolean);
      if (problems.length > 0) failures++;
      console.log(
        JSON.stringify({
          ok: problems.length === 0,
          view: view.id,
          ...(problems.length > 0 && { problems }),
          lanes: got.lanes,
          ...diff,
          ms: got.elapsedMs,
          cpuMs: cpu.elapsedMs,
          ...(errors.length > 0 && { errors }),
          ...(got.warnings.length > 0 && {
            warnings: got.warnings.slice(0, 5),
          }),
        }),
      );
    }
  }
} finally {
  server.server.close();
}
console.log(failures > 0 ? `FAIL: ${failures} loads` : "PASS");
process.exit(failures > 0 ? 1 : 0);
