// Per-tile reference-orbit cost of the WebGPU perturbation lane (G3 turn-on
// item 1, bench/LOG.md 2026-11-25). With referenceBlock B > 0 each tile is
// referenced at its own block centre (the origin's block keeps the origin), so
// a load pays one BigInt orbit per block on the worker, before that tile
// dispatches, where wasm pays one orbit per worker per view. This lays out the
// visible grid the way run-grid / run-e2e do (Leaflet zoom 12 with a zoom
// offset, 200 px tiles, centre-first order), builds every tile's reference
// exactly as client/js/gpuPerturb.js does (its own helpers, imported from the
// source file untouched), and times each orbit in node.
//
//   node src/gpu-orbit.mjs [--corpus corpus/grid-regression.json]
//     [--viewport 1600x900] [--block 1] [--repeat 3] [--pool 7] [--filter s]
//
// Orbit lengths are deterministic. Times are single-threaded node BigInt and
// rise with machine load, so read them as a bound; take the minimum of
// --repeat runs per orbit. The per-load cost is reported as the orbit time
// spread over the pool (sum / pool, the floor if every worker builds an equal
// share) and as the longest single orbit (paid by the tile that waits on it).

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { caseToWasmArgs } from "./normalize.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const clientSource = readFileSync(
  join(here, "../../client/js/gpuPerturb.js"),
  "utf8",
);
// The module has no imports, so it loads from a data URL with its private
// helpers re-exported; the client file itself is not modified.
const lane = await import(
  "data:text/javascript," +
    encodeURIComponent(
      clientSource +
        "\nexport { referenceOrbit, referenceTile, fixedOffset, toFixed, MAX_ORBIT_LENGTH };\n",
    )
);

const LAYOUT_TILE_PX = 200;

function parseArgs(argv) {
  const opts = {
    corpus: join(here, "../corpus/grid-regression.json"),
    viewport: { width: 1600, height: 900 },
    block: 1,
    repeat: 3,
    pool: 7,
    filter: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--corpus") opts.corpus = resolve(argv[++i]);
    else if (arg === "--viewport") {
      const [w, h] = argv[++i].split("x").map(Number);
      opts.viewport = { width: w, height: h };
    } else if (arg === "--block") opts.block = Number(argv[++i]);
    else if (arg === "--repeat") opts.repeat = Number(argv[++i]);
    else if (arg === "--pool") opts.pool = Number(argv[++i]);
    else if (arg === "--filter") opts.filter = argv[++i];
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  return opts;
}

// Same layout as run-grid.mjs visibleTiles.
function visibleTiles(tileZoom, viewport) {
  const center = 0.64 * 2 ** tileZoom;
  const halfX = viewport.width / (2 * LAYOUT_TILE_PX);
  const halfY = viewport.height / (2 * LAYOUT_TILE_PX);
  const tiles = [];
  for (
    let y = Math.floor(center - halfY);
    y <= Math.floor(center + halfY);
    y++
  ) {
    for (
      let x = Math.floor(center - halfX);
      x <= Math.floor(center + halfX);
      x++
    ) {
      tiles.push({ x, y });
    }
  }
  tiles.sort(
    (a, b) =>
      (a.x + 0.5 - center) ** 2 +
      (a.y + 0.5 - center) ** 2 -
      ((b.x + 0.5 - center) ** 2 + (b.y + 0.5 - center) ** 2),
  );
  return tiles;
}

// gpuPerturb.js orbitFor's reference choice, minus the GPU buffers: the
// centre of the tile's block, or the view origin in the origin's block.
function referenceFor(payload, block) {
  const { bounds, zoomOffset } = payload;
  const effectiveZoom = bounds.zoom + zoomOffset;
  const bits = Math.ceil((Math.max(0, effectiveZoom) + 64) / 32) * 32;
  const length = Math.min(payload.iterations, lane.MAX_ORBIT_LENGTH) + 1;
  const ref = lane.referenceTile(bounds, block);
  const cr = lane.toFixed(payload.originRe, bits);
  const ci = lane.toFixed(payload.originIm, bits);
  const points = [
    ref
      ? {
          cr: cr + lane.fixedOffset(ref.x, bounds.zoom, zoomOffset, bits),
          ci: ci - lane.fixedOffset(ref.y, bounds.zoom, zoomOffset, bits),
        }
      : { cr, ci },
  ];
  return { key: `${ref?.x ?? "o"}|${ref?.y ?? "o"}`, points, bits, length };
}

// Builds a reference's orbit (orbitFor's referenceOrbit call); returns its
// length. (A multi-candidate variant was measured 2026-11-30, bench/LOG.md.)
function buildReference(ref) {
  let best = 0;
  for (const { cr, ci } of ref.points) {
    const { margins } = lane.referenceOrbit(cr, ci, ref.bits, ref.length);
    best = Math.max(best, margins.length);
    if (margins.length > ref.length) break;
  }
  return best;
}

const opts = parseArgs(process.argv.slice(2));
const corpus = JSON.parse(readFileSync(opts.corpus, "utf8"));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

console.log(
  `gpu-orbit: referenceBlock ${opts.block}, viewport ${opts.viewport.width}x${opts.viewport.height}, pool ${opts.pool}, min of ${opts.repeat}`,
);
console.log(
  "case | tiles | references | full-length | median len | max len | sum ms | sum/pool ms | max ms | ms per 10k iter",
);
for (const benchCase of corpus.cases) {
  if (opts.filter && !benchCase.id.includes(opts.filter)) continue;
  const [base] = caseToWasmArgs(benchCase, corpus.defaults);
  const tileZoom = base.bounds.zoom;
  const spacing =
    (TILE_SPACE_SCALE_FROM_ZOOM(tileZoom) * 2 ** -base.zoomOffset) /
    (base.imageWidth - 1);
  if (spacing > 2 ** -37.5 || spacing < 2 ** -65.5) continue;
  const orbits = new Map();
  for (const tile of visibleTiles(tileZoom, opts.viewport)) {
    const payload = {
      ...base,
      bounds: {
        xMin: tile.x,
        xMax: tile.x + 1,
        yMin: tile.y,
        yMax: tile.y + 1,
        zoom: tileZoom,
      },
    };
    const ref = referenceFor(payload, opts.block);
    if (!orbits.has(ref.key)) orbits.set(ref.key, ref);
  }
  const rows = [];
  for (const ref of orbits.values()) {
    let best = Infinity;
    let len = 0;
    for (let r = 0; r < opts.repeat; r++) {
      const t0 = performance.now();
      len = buildReference(ref);
      best = Math.min(best, performance.now() - t0);
    }
    rows.push({ len, ms: best, full: len > ref.length });
  }
  const sum = rows.reduce((a, r) => a + r.ms, 0);
  const iters = rows.reduce((a, r) => a + r.len, 0);
  const max = Math.max(...rows.map((r) => r.ms));
  console.log(
    [
      benchCase.id,
      visibleTiles(tileZoom, opts.viewport).length,
      rows.length,
      rows.filter((r) => r.full).length,
      median(rows.map((r) => r.len)),
      Math.max(...rows.map((r) => r.len)),
      sum.toFixed(0),
      (sum / opts.pool).toFixed(0),
      max.toFixed(1),
      ((sum / iters) * 1e4).toFixed(2),
    ].join(" | "),
  );
}

// Unscaled width of one tile at tileZoom in the complex plane (gpuPerturb.js
// tileCoordinateOffset: coordinate * (200/128) * 2^-(tileZoom - 2)).
function TILE_SPACE_SCALE_FROM_ZOOM(tileZoom) {
  return (200 / 128) * 2 ** -(tileZoom - 2);
}
