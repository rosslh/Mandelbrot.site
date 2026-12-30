/* global GPUBufferUsage, GPUMapMode, GPUShaderStage */
// WebGPU perturbation kernel (backlog G3): renders deep tiles for gpu.js.
// Ported from the bench prototype bench/page/gpu-perturb.js with the options
// its verdicts were taken on (bench/LOG.md 2026-11-16..18): plain-f32 pixel
// deltas around a reference orbit, the `split` multiplier step, branchless
// Brent periodicity in the ring waves, and the shallow Mariani-Silver block
// tree (20 px rings, then one leaf wave).
//
// It follows perturbation.rs's perturbed_escape_iterations_f64: the reference
// orbit Z_n at the reference (BigInt fixed point here, rounded to f32 hi + lo
// pairs), dz' = (2Z + dz)dz + dc evaluated in the split form below, z =
// Z_{n+1} + dz (Z's hi part only), and the same rebase rule (restart at Z_0
// with dz = z when the orbit runs out or |z| < |dz|). The first step is not
// counted, so counts match the direct renderer's. Smoothing is done on the
// CPU in f64.
//
// The output can never match wasm byte for byte, so it is judged against
// BigInt truth (Ross, 2026-11-17). Which tiles it renders is decided in
// gpuSupport.js.

import { MAX_ITERATIONS } from "./gpuSupport.js";

const TILE_SPACE_SCALE = 200 / 128;
const ESCAPE_RADIUS = 3;
const MAX_ORBIT_LENGTH = 1 << 20;

// Precision tier reported to the diagnostics overlay: the one the wasm uses
// for the same tiles (RenderTier::Perturbation).
const TIER = 1;

// Most worst-case steps (pixels x budget) one GPU job may hold. Operating
// systems reset a GPU whose job runs too long (2 s on Windows), and macOS
// aborts jobs that keep the screen waiting. With seven workers on an M1 Pro
// (about 14G steps/s), one view lost jobs on every load at 2^30 and on up to
// half of them at 2^29; none did at 2^28 (bench/LOG.md 2026-12-30). Smaller
// jobs waste a fast GPU, because each one waits for its slowest pixel: 2^27
// made the heaviest views take nearly twice as long again.
const MAX_JOB_STEPS = 2 ** 28;
// Jobs one tile may have queued: enough to keep the GPU busy, few enough that
// the workers' tiles take turns on it and a terminated worker stops soon.
const MAX_QUEUED_JOBS = 2;
const WORKGROUP_SIZE = 64;

// The shader holds pixel deltas multiplied by 2^100. f32 has no normal
// numbers below 2^-126, and GPUs flush smaller ones to zero: unscaled, the
// image starts to break at pixel spacing 2^-123 (zoom 118). Multiplying by a
// power of two is exact, so shallower tiles come out the same. A larger scale
// would reach deeper but overflow (2^128) sooner, on tiles far outside the
// set, where a delta is multiplied by an orbit value of its own size.
const DELTA_SCALE = 2 ** 100;

const BLOCK = 20;
const FILLED = 1;
const SPLIT = 2;
const TREE_CACHE_LIMIT = 4;

// One counted step: dz' = 2Z_hi dz + ((2Z_lo + dz) dz + dc), z = Z_{n+1} + dz
// (Z's hi part only), then rebase when the orbit runs out or |z| < |dz|. The
// code's dz, dc and margins are times SCALE.
// The split form keeps Z_lo, which a rounded multiplier t = 2Z + dz drops the
// same way for every pixel while dz is far below ulp(2Z): a coherent error
// the truth tier's sign axis flags (LOG 2026-11-18). The barriers pin the
// evaluation order: Metal compiles with fast math and would otherwise fold
// (b + dc) into (a + b) + dc.
//
// The escape test is |Z + dz|^2 - R^2 ~= m_n + dz.(2Z_n + dz) >= 0 (Z's hi part
// in 2Z_n, an error of about 2 Z_lo dz), with m_n = |Z_n|^2 - R^2 taken exact
// from the BigInt orbit, and it runs before the rebase. On the rounded z it is
// wrong whenever dz is below ulp(Z) at the escape step (low-iteration deep
// views, whose whole tile escapes alongside the reference): z then loses dz,
// and every pixel of the tile gets the same answer (bench/LOG.md 2026-11-20).
// Where dz outgrows Z (only at a rebase) the margin form cancels large terms,
// and the rounded z is the more precise test, so the rebase branch uses it.
const STEP = /* wgsl */ `
    let Z = orbit[n];
    let h = 2.0 * Z.xy;
    let u = opaque(2.0 * Z.zw + dz * UNSCALE);
    let a = opaque(vec2<f32>(h.x * dz.x - h.y * dz.y, h.x * dz.y + h.y * dz.x));
    dz = a + opaque(vec2<f32>(u.x * dz.x - u.y * dz.y, u.x * dz.y + u.y * dz.x) + dc);
    n = n + 1u;
    let Zn = orbit[n].xy;
    let d = dz * UNSCALE;
    z = Zn + d;
    esc = margin[n] + dot(2.0 * Zn + d, dz);
    if (n == last || dot(z, z) < dot(d, d)) {
      if (dot(d, d) > dot(Zn, Zn)) { esc = dot(z, z) - ${ESCAPE_RADIUS * ESCAPE_RADIUS}.0; }
      dz = z * SCALE;
      n = 0u;
    }`;

// Ring waves: per-iteration Brent periodicity on the full state (dz, n), as in
// perturbed_escape_iterations_f64. Branchless (LOG 2026-11-16): the uncounted
// first step is peeled, the cycle test is in the loop's exit condition, and
// the save at each power-of-two i is a select.
const PERIODIC_BODY = /* wgsl */ `
  {${STEP}
  }
  var savedDz = dz;
  var savedN = n;
  var cycle = false;
  loop {
    if (esc >= 0.0 || i >= params.maxIterations || cycle) { break; }
    i = i + 1u;${STEP}
    cycle = n == savedN && all(dz == savedDz);
    let save = (i & (i - 1u)) == 0u;
    savedDz = select(savedDz, dz, save);
    savedN = select(savedN, n, save);
  }
  if (cycle) { i = params.maxIterations; }`;

// Leaf wave: no periodicity (interior blocks were already filled by the rings,
// LOG 2026-11-17).
const PLAIN_BODY = /* wgsl */ `
  {${STEP}
  }
  loop {
    if (esc >= 0.0 || i >= params.maxIterations) { break; }
    i = i + 1u;${STEP}
  }`;

// Lost jobs. An operating system can abort a job that holds the GPU too long,
// and Chrome does not tell the page (macOS, bench/LOG.md 2026-12-30): the job's
// writes are missing, later jobs still run, and every buffer keeps what the
// previous tile left there. So each tile has its own tag, carried in the high
// bits of every word it writes, and the leaf wave writes a word even for
// pixels it need not compute. A pixel without the tile's tag after readback
// means a job was lost, whichever one it was. New buffers hold zeros, and tags
// start at 1.
const COUNT_BITS = Math.ceil(Math.log2(MAX_ITERATIONS + 2));
const MAX_TAG = 2 ** (32 - COUNT_BITS) - 1;

// Output words per pixel: tag and count + 1, then the final z as two f32s.
const shader = (periodic) => /* wgsl */ `
const FILLED = ${FILLED}u;
const SPLIT = ${SPLIT}u;
const SCALE = ${DELTA_SCALE}f;
const UNSCALE = ${1 / DELTA_SCALE}f;
struct Params { width: u32, height: u32, maxIterations: u32, orbitLen: u32, zero: u32, tag: u32, _p1: u32, _p2: u32 };
struct Level { taskStart: u32, taskCount: u32, rectCount: u32, _p0: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
// Z_n as (hi.re, hi.im, lo.re, lo.im), then a 1 (see uploaded).
@group(0) @binding(2) var<storage, read> orbit: array<vec4<f32>>;
// Per-axis pixel deltas from the reference times SCALE: width real parts,
// height imaginary parts, then the tile's tag (see uploaded).
@group(0) @binding(3) var<storage, read> dcs: array<f32>;
// Blocks (static per tile shape, see blockTree): tasks are (pixel, block),
// rects are each block's (x0, y0, x1, y1), one tagged state word per block.
@group(0) @binding(4) var<storage, read> tasks: array<vec2<u32>>;
@group(0) @binding(5) var<storage, read> rects: array<vec4<u32>>;
@group(0) @binding(6) var<storage, read_write> state: array<u32>;
// m_n = |Z_n|^2 - R^2 times SCALE, one per orbit entry (see STEP).
@group(0) @binding(7) var<storage, read> margin: array<f32>;
@group(1) @binding(0) var<uniform> level: Level;

fn opaque(x: vec2<f32>) -> vec2<f32> { return bitcast<vec2<f32>>(bitcast<vec2<u32>>(x) ^ vec2<u32>(params.zero)); }

fn iterate(pixel: u32) {
  let dc = vec2<f32>(dcs[pixel % params.width], dcs[params.width + pixel / params.width]);
  let last = params.orbitLen - 1u;
  var n = 0u;
  var dz = vec2<f32>(0.0, 0.0);
  var z = vec2<f32>(0.0, 0.0);
  var esc = -1.0;
  var i = 0u;
  ${periodic ? PERIODIC_BODY : PLAIN_BODY}
  let base = 3u * pixel;
  out[base + 1u] = bitcast<u32>(z.x);
  out[base + 2u] = bitcast<u32>(z.y);
  out[base] = params.tag | (i + 1u);
}

fn interior() -> u32 { return params.tag | (params.maxIterations + 1u); }

// First wave: every block's ring.
@compute @workgroup_size(${WORKGROUP_SIZE})
fn ring(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= level.taskCount) { return; }
  iterate(tasks[level.taskStart + id.x].x);
}

fn interiorAt(x: u32, y: u32) -> bool { return out[3u * (y * params.width + x)] == interior(); }

// Whether the tile's uploads arrived: they can be lost like jobs, leaving new
// buffers at zero and dcs at the previous tile's. A lost params or tasks
// upload shows up in the words the jobs write.
fn uploaded(rect: vec4<u32>) -> bool {
  return dcs[params.width + params.height] == f32(params.tag >> ${COUNT_BITS}u)
    && orbit[params.orbitLen].x == 1.0 && margin[0] != 0.0 && rect.z != 0u;
}

// After the rings: a block whose whole ring is at the budget is filled, any
// other is split.
@compute @workgroup_size(${WORKGROUP_SIZE})
fn classify(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= level.rectCount) { return; }
  let b = rects[id.x];
  if (!uploaded(b)) { return; }
  var all = true;
  for (var x = b.x; x < b.z && all; x++) { all = interiorAt(x, b.y) && interiorAt(x, b.w - 1u); }
  for (var y = b.y + 1u; y + 1u < b.w && all; y++) { all = interiorAt(b.x, y) && interiorAt(b.z - 1u, y); }
  state[id.x] = params.tag | select(SPLIT, FILLED, all);
}

// Second wave: every pixel inside the rings, computed in split blocks and
// interior in filled ones. A block without this tile's state (its classify or
// an upload was lost) is left unwritten, and so found by the readback check.
@compute @workgroup_size(${WORKGROUP_SIZE})
fn leaf(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= level.taskCount) { return; }
  let task = tasks[level.taskStart + id.x];
  let block = state[task.y];
  if (block == (params.tag | SPLIT)) { iterate(task.x); }
  if (block == (params.tag | FILLED)) { out[3u * task.x] = interior(); }
}
`;

// The block tree for one tile shape: BLOCK px blocks (ragged at the edges),
// the pixels on their rings, then the pixels inside the rings. Each pixel is
// in exactly one of the two waves.
function blockTree(width, height) {
  const rects = [];
  const ring = [];
  const inside = [];
  for (let y0 = 0; y0 < height; y0 += BLOCK)
    for (let x0 = 0; x0 < width; x0 += BLOCK) {
      const block = rects.length / 4;
      const x1 = Math.min(width, x0 + BLOCK);
      const y1 = Math.min(height, y0 + BLOCK);
      rects.push(x0, y0, x1, y1);
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const onRing = x === x0 || y === y0 || x === x1 - 1 || y === y1 - 1;
          (onRing ? ring : inside).push(y * width + x, block);
        }
    }
  return {
    tasks: Uint32Array.from([...ring, ...inside]),
    rects: Uint32Array.from(rects),
    ringCount: ring.length / 2,
    insideCount: inside.length / 2,
  };
}

// Decimal string -> BigInt fixed point with `bits` fraction bits. Throws on
// anything that is not a plain decimal (the tile then renders through wasm).
function toFixed(text, bits) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(
    String(text).trim(),
  );
  if (!match || (match[2] === "" && (match[3] ?? "") === "")) {
    throw new Error(`Unparseable origin: ${text}`);
  }
  const [, sign, whole, fraction = "", exp = "0"] = match;
  const digits = BigInt((whole || "0") + fraction);
  const scale = fraction.length - Number(exp);
  if (Math.abs(scale) > 10000) throw new Error(`Origin out of range: ${text}`);
  const value =
    scale >= 0
      ? (digits << BigInt(bits)) / 10n ** BigInt(scale)
      : (digits * 10n ** BigInt(-scale)) << BigInt(bits);
  return sign === "-" ? -value : value;
}

// Z_0 = 0, Z_1 = c (fixed point with `bits` fraction bits), ... until |Z|^2 > R^2 or `length` + 1 entries (the
// prototype's shape, which the gate runs were taken on), as f32
// (hi.re, hi.im, lo.re, lo.im) quadruples, and the escape margins |Z_n|^2 -
// R^2 times DELTA_SCALE, exact in fixed point before the f32 rounding.
function referenceOrbit(cr, ci, bits, length) {
  const B = BigInt(bits);
  // Keeps full relative precision. An orbit value near 0 (a deep minibrot)
  // or a margin near 0 (a tile on the edge between two escape counts) can be
  // as small as the deltas themselves.
  const unit = 2 ** -bits;
  const toNumber = (x) => Number(x) * unit;
  const values = new Float32Array(4 * (length + 2));
  const margins = new Float32Array(length + 1);
  const radius2 = BigInt(ESCAPE_RADIUS * ESCAPE_RADIUS) << B;
  margins[0] = -(ESCAPE_RADIUS * ESCAPE_RADIUS) * DELTA_SCALE;
  let count = 1;
  let zr = cr;
  let zi = ci;
  while (count <= length) {
    const r = toNumber(zr);
    const im = toNumber(zi);
    const hr = Math.fround(r);
    const hi = Math.fround(im);
    values.set([hr, hi, Math.fround(r - hr), Math.fround(im - hi)], 4 * count);
    const zr2 = (zr * zr) >> B;
    const zi2 = (zi * zi) >> B;
    margins[count] = toNumber(zr2 + zi2 - radius2) * DELTA_SCALE;
    count++;
    if (r * r + im * im > ESCAPE_RADIUS * ESCAPE_RADIUS) break;
    const zri = (zr * zi) >> B;
    zr = zr2 - zi2 + cr;
    zi = 2n * zri + ci;
  }
  values[4 * count] = 1; // marks the end, see the shader's uploaded()
  return {
    values: values.subarray(0, 4 * (count + 1)),
    margins: margins.subarray(0, count),
  };
}

function tileCoordinateOffset(coordinate, tileZoom) {
  return coordinate * TILE_SPACE_SCALE * 2 ** -(tileZoom - 2) - 4;
}

// Where the reference orbit sits. referenceBlock 0 puts it at the view
// origin, which stays put while the user pans and zooms (MandelbrotMap.ts
// re-centres it only at a Leaflet zoom rebase), so a tile K tiles away keeps
// only about 24 - log2(K * 200) sub-pixel bits in its f32 deltas. Measured
// with gpu-check --far on the 2026-11-19 holdout (z33-z60, bench/LOG.md
// 2026-11-25): one tile away already drops it from 35/40 to 30/40, and
// exact pixels from 62.8% to 50.5%. referenceBlock B > 0 puts it at the
// centre of the B x B block of tiles (aligned in tile coordinates at the
// tile's zoom) that holds the tile, except in the origin's own block, which
// keeps the origin (referenceTile). With B = 1, a reference per tile, the
// output at K = 1, 2 and 4 tiles was the same as at K = 0 statistic for
// statistic (34/40, 62.8% exact; measured at Leaflet zoom 12, where the bench
// lays tiles out); B = 4 already costs accuracy (56.9% exact at K = 0). The
// block centre is an exact dyadic offset from the origin, so the reference is
// exact in fixed point, and the pixel offsets from it are computed in f64 as
// before. Each new reference costs a BigInt orbit on the worker (about
// 25-55 ms for 50k iterations on the M1 Pro) before the tile dispatches.
export const DEFAULT_REFERENCE_BLOCK = 1;

// The reference's tile coordinates { x, y }, or null for the view origin:
// the origin itself when the tile's block holds it (the origin is the
// user's chosen point, usually on structure with a long orbit, and there it
// passes the holdout more often than the block centre: 71/80 vs 65/80 over
// two seeds at equal exact-pixel shares, bench/LOG.md 2026-11-25), else the
// centre of the block holding the tile's centre. The origin sits at tile
// coordinate 0.64 * 2^tileZoom on both axes (where tileCoordinateOffset is
// 0), at any zoomOffset.
function referenceTile(bounds, block) {
  if (!block) return null;
  const blockOf = (v) => Math.floor(v / block);
  const x = blockOf((bounds.xMin + bounds.xMax) / 2);
  const y = blockOf((bounds.yMin + bounds.yMax) / 2);
  const origin = blockOf(0.64 * 2 ** bounds.zoom);
  if (x === origin && y === origin) return null;
  return { x: (x + 0.5) * block, y: (y + 0.5) * block };
}

// Tile coordinate (a multiple of 1/2) -> fixed point offset from the origin
// with `bits` fraction bits: (c * 25 * 2^-(tileZoom + 2) - 4) * 2^-zoomOffset,
// exact (bits exceeds tileZoom + zoomOffset + 3 at every covered depth).
function fixedOffset(coordinate, tileZoom, zoomOffset, bits) {
  const twice = BigInt(Math.round(coordinate * 2));
  const unitShift = bits - tileZoom - 3 - zoomOffset;
  const offsetShift = bits - zoomOffset;
  if (unitShift < 0 || offsetShift < 0) throw new Error("Offset precision");
  return ((twice * 25n) << BigInt(unitShift)) - (4n << BigInt(offsetShift));
}

// Creates the kernel's pipelines on an existing device. Resolves to
// { renderValues(payload, onProgress) -> { values, minIter, maxIter, tier } }.
// `breakShader` and `dropJob` are test-only failures: invalid WGSL, and a job
// ("first", "classify", "middle" or "last") lost from every tile but the first.
export async function createPerturbKernel(
  device,
  {
    referenceBlock = DEFAULT_REFERENCE_BLOCK,
    breakShader = false,
    dropJob = null,
  } = {},
) {
  if (!Number.isInteger(referenceBlock) || referenceBlock < 0) {
    throw new Error(`referenceBlock must be a non-negative integer`);
  }
  const storage = (binding, type) => ({
    binding,
    visibility: GPUShaderStage.COMPUTE,
    buffer: { type },
  });
  const layout0 = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform" },
      },
      storage(1, "storage"),
      storage(2, "read-only-storage"),
      storage(3, "read-only-storage"),
      storage(4, "read-only-storage"),
      storage(5, "read-only-storage"),
      storage(6, "storage"),
      storage(7, "read-only-storage"),
    ],
  });
  const layout1 = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform" },
      },
    ],
  });
  const layout = device.createPipelineLayout({
    bindGroupLayouts: [layout0, layout1],
  });

  device.pushErrorScope("validation");
  const ringModule = device.createShaderModule({
    code: breakShader ? "this is not wgsl" : shader(true),
  });
  const leafModule = device.createShaderModule({
    code: shader(false),
  });
  const [ring, classify, leaf, initError] = await Promise.allSettled([
    device.createComputePipelineAsync({
      layout,
      compute: { module: ringModule, entryPoint: "ring" },
    }),
    device.createComputePipelineAsync({
      layout,
      compute: { module: ringModule, entryPoint: "classify" },
    }),
    device.createComputePipelineAsync({
      layout,
      compute: { module: leafModule, entryPoint: "leaf" },
    }),
    device.popErrorScope(),
  ]);
  if (initError.status === "fulfilled" && initError.value) {
    throw new Error(`GPU shader error: ${initError.value.message}`);
  }
  for (const result of [ring, classify, leaf]) {
    if (result.status === "rejected") throw result.reason;
  }
  const ringPipeline = ring.value;
  const classifyPipeline = classify.value;
  const leafPipeline = leaf.value;

  const uniform = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  // The slice of the block tree the next job covers; rewritten per job.
  const levelBuffer = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const levelBindGroup = device.createBindGroup({
    layout: layout1,
    entries: [{ binding: 0, resource: { buffer: levelBuffer } }],
  });

  // Block trees per tile shape, with their state buffer.
  // Few shapes occur (tile size x supersampling); the cap bounds what odd
  // shapes (image exports) can pin.
  const trees = new Map();
  const destroyTree = (tree) => {
    for (const buffer of tree.buffers) buffer.destroy();
  };
  const treeFor = (width, height) => {
    const key = `${width}x${height}`;
    const hit = trees.get(key);
    if (hit) {
      trees.delete(key);
      trees.set(key, hit);
      return hit;
    }
    const tree = blockTree(width, height);
    const buffers = [];
    const upload = (array, usage) => {
      const buffer = device.createBuffer({
        size: Math.max(16, array.byteLength),
        usage: usage | GPUBufferUsage.COPY_DST,
      });
      buffers.push(buffer);
      device.queue.writeBuffer(buffer, 0, array);
      return buffer;
    };
    const state = device.createBuffer({
      size: Math.max(16, tree.rects.length),
      usage: GPUBufferUsage.STORAGE,
    });
    buffers.push(state);
    const entry = {
      tasks: upload(tree.tasks, GPUBufferUsage.STORAGE),
      rects: upload(tree.rects, GPUBufferUsage.STORAGE),
      state,
      ringCount: tree.ringCount,
      insideCount: tree.insideCount,
      rectCount: tree.rects.length / 4,
      buffers,
    };
    trees.set(key, entry);
    if (trees.size > TREE_CACHE_LIMIT) {
      const [oldestKey, oldest] = trees.entries().next().value;
      trees.delete(oldestKey);
      destroyTree(oldest);
    }
    return entry;
  };

  // Reference orbits (see referenceBlock), most recently used last. With the
  // view origin as the reference there is one per worker, like wasm's
  // thread-local orbit cache; with block references a worker sees a few
  // blocks at once, so it keeps a few.
  const ORBIT_CACHE_LIMIT = referenceBlock ? 4 : 1;
  const orbits = new Map();
  const destroyOrbit = (entry) => {
    entry.buffer.destroy();
    entry.marginBuffer.destroy();
  };
  const orbitFor = async (payload) => {
    const { bounds, zoomOffset } = payload;
    const effectiveZoom = bounds.zoom + zoomOffset;
    const bits = Math.ceil((Math.max(0, effectiveZoom) + 64) / 32) * 32;
    const length = Math.min(payload.maxIterations, MAX_ORBIT_LENGTH) + 1;
    const ref = referenceTile(bounds, referenceBlock);
    const refX = ref?.x ?? null;
    const refY = ref?.y ?? null;
    const key =
      `${payload.originRe}|${payload.originIm}|${bits}|${length}|` +
      `${refX}|${refY}|${bounds.zoom}|${zoomOffset}`;
    const cached = orbits.get(key);
    if (cached) {
      orbits.delete(key);
      orbits.set(key, cached);
      return cached;
    }
    let cr = toFixed(payload.originRe, bits);
    let ci = toFixed(payload.originIm, bits);
    if (refX !== null) {
      cr += fixedOffset(refX, bounds.zoom, zoomOffset, bits);
      ci -= fixedOffset(refY, bounds.zoom, zoomOffset, bits);
    }
    const { values, margins } = referenceOrbit(cr, ci, bits, length);
    while (orbits.size >= ORBIT_CACHE_LIMIT) {
      const [oldestKey, oldest] = orbits.entries().next().value;
      orbits.delete(oldestKey);
      destroyOrbit(oldest);
    }
    // An allocation failure is not cached: the tile falls back to wasm, and
    // the next tile with this reference tries again.
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    const buffer = device.createBuffer({
      size: values.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const marginBuffer = device.createBuffer({
      size: Math.max(16, margins.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const validationError = await device.popErrorScope();
    const memoryError = await device.popErrorScope();
    const allocationError = validationError ?? memoryError;
    if (allocationError) {
      buffer.destroy();
      marginBuffer.destroy();
      throw new Error(
        `GPU orbit allocation failed: ${allocationError.message}`,
      );
    }
    device.queue.writeBuffer(buffer, 0, values);
    device.queue.writeBuffer(marginBuffer, 0, margins);
    const entry = {
      key,
      buffer,
      marginBuffer,
      length: margins.length,
      // The reference's offset from the origin in unscaled tile space (the
      // units of tileCoordinateOffset), 0 at the origin.
      offsetRe: refX === null ? 0 : tileCoordinateOffset(refX, bounds.zoom),
      offsetIm: refY === null ? 0 : -tileCoordinateOffset(refY, bounds.zoom),
    };
    orbits.set(key, entry);
    return entry;
  };

  // Output, readback and delta buffers, reused across tiles and regrown when a
  // larger tile arrives (one tile is in flight per worker at a time).
  let capacity = 0;
  let axisCapacity = 0;
  let outBuffer = null;
  let readback = null;
  let dcBuffer = null;
  const ensureCapacity = async (pixels, axisLength) => {
    if (pixels <= capacity && axisLength <= axisCapacity) return;
    pixels = Math.max(pixels, capacity);
    axisLength = Math.max(axisLength, axisCapacity);
    outBuffer?.destroy();
    readback?.destroy();
    dcBuffer?.destroy();
    capacity = 0;
    axisCapacity = 0;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    outBuffer = device.createBuffer({
      size: pixels * 12,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    readback = device.createBuffer({
      size: pixels * 12,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    dcBuffer = device.createBuffer({
      size: Math.max(16, axisLength * 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const validationError = await device.popErrorScope();
    const memoryError = await device.popErrorScope();
    const allocationError = validationError ?? memoryError;
    if (allocationError) {
      throw new Error(
        `GPU buffer allocation failed: ${allocationError.message}`,
      );
    }
    capacity = pixels;
    axisCapacity = axisLength;
  };

  // Forgets everything on the GPU, so the next tile starts from new buffers.
  const reset = () => {
    for (const orbit of orbits.values()) destroyOrbit(orbit);
    orbits.clear();
    for (const tree of trees.values()) destroyTree(tree);
    trees.clear();
    capacity = 0;
    axisCapacity = 0;
  };

  let tag = 0;

  // Runs a tile's GPU work as a series of jobs of at most MAX_JOB_STEPS: the
  // ring wave in slices, with the classify pass in its last one, then the leaf
  // wave in slices, with the readback copy in its last one. Queue order
  // guarantees each job sees the level written just before it.
  const runJobs = async (tree, bindGroup, maxIterations, bytes, onProgress) => {
    const queued = [];
    const drop = tag > 1 ? dropJob : null;
    const maxTasks =
      Math.max(1, Math.floor(MAX_JOB_STEPS / maxIterations / WORKGROUP_SIZE)) *
      WORKGROUP_SIZE;
    const total = tree.ringCount + tree.insideCount;
    for (let start = 0; start < total; ) {
      const isRing = start < tree.ringCount;
      const waveEnd = isRing ? tree.ringCount : total;
      const end = Math.min(waveEnd, start + maxTasks);
      device.queue.writeBuffer(
        levelBuffer,
        0,
        new Uint32Array([start, end - start, tree.rectCount, 0]),
      );
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setBindGroup(0, bindGroup);
      pass.setBindGroup(1, levelBindGroup);
      pass.setPipeline(isRing ? ringPipeline : leafPipeline);
      pass.dispatchWorkgroups(Math.ceil((end - start) / WORKGROUP_SIZE));
      if (isRing && end === waveEnd && drop !== "classify") {
        pass.setPipeline(classifyPipeline);
        pass.dispatchWorkgroups(Math.ceil(tree.rectCount / WORKGROUP_SIZE));
      }
      pass.end();
      if (end === total) {
        encoder.copyBufferToBuffer(outBuffer, 0, readback, 0, bytes);
      }
      const isDropped =
        (drop === "first" && start === 0) ||
        (drop === "middle" && !isRing && end < total) ||
        (drop === "last" && end === total);
      device.queue.submit(isDropped ? [] : [encoder.finish()]);
      const finished = device.queue.onSubmittedWorkDone();
      // A crash rejects every queued job, awaited or not.
      finished.catch(() => {});
      queued.push(finished);
      if (queued.length >= MAX_QUEUED_JOBS && end < total) {
        await queued.shift();
        onProgress();
      }
      start = end;
    }
  };

  const renderValues = async (payload, onProgress = () => {}) => {
    const {
      bounds,
      zoomOffset,
      imageWidth: width,
      imageHeight: height,
      maxIterations,
    } = payload;
    if (maxIterations > MAX_ITERATIONS) throw new Error("Budget too large");
    if (tag === MAX_TAG) {
      // Tags are about to repeat: leave no word that carries an old one.
      reset();
      tag = 0;
    }
    tag++;
    const reference = await orbitFor(payload);
    // PerturbedFrame::new's offsets (linspace semantics), times 2^-zoomOffset.
    const scale = 2 ** -zoomOffset;
    const xMin = tileCoordinateOffset(bounds.xMin, bounds.zoom);
    const xMax = tileCoordinateOffset(bounds.xMax, bounds.zoom);
    const yMin = -tileCoordinateOffset(bounds.yMin, bounds.zoom);
    const yMax = -tileCoordinateOffset(bounds.yMax, bounds.zoom);
    const columnStep = (xMax - xMin) / (width - 1);
    const rowStep = (yMax - yMin) / (height - 1);
    const dcs = new Float32Array(width + height + 1);
    for (let x = 0; x < width; x++)
      dcs[x] =
        (xMin + columnStep * x - reference.offsetRe) * scale * DELTA_SCALE;
    for (let y = 0; y < height; y++)
      dcs[width + y] =
        (yMin + rowStep * y - reference.offsetIm) * scale * DELTA_SCALE;

    dcs[width + height] = tag;

    const pixels = width * height;
    await ensureCapacity(pixels, dcs.length);
    const tree = treeFor(width, height);
    device.queue.writeBuffer(
      uniform,
      0,
      new Uint32Array([
        width,
        height,
        maxIterations,
        reference.length,
        0,
        tag * 2 ** COUNT_BITS,
        0,
        0,
      ]),
    );
    device.queue.writeBuffer(dcBuffer, 0, dcs);

    device.pushErrorScope("validation");
    const bindGroup = device.createBindGroup({
      layout: layout0,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: outBuffer, size: pixels * 12 } },
        { binding: 2, resource: { buffer: reference.buffer } },
        { binding: 3, resource: { buffer: dcBuffer } },
        { binding: 4, resource: { buffer: tree.tasks } },
        { binding: 5, resource: { buffer: tree.rects } },
        { binding: 6, resource: { buffer: tree.state } },
        { binding: 7, resource: { buffer: reference.marginBuffer } },
      ],
    });
    await runJobs(tree, bindGroup, maxIterations, pixels * 12, onProgress);
    const submitError = device.popErrorScope().catch(() => null);

    await readback.mapAsync(GPUMapMode.READ, 0, pixels * 12);
    let words;
    try {
      const error = await submitError;
      if (error) throw new Error(`GPU dispatch error: ${error.message}`);
      words = new Uint32Array(readback.getMappedRange(0, pixels * 12).slice(0));
    } finally {
      readback.unmap();
    }
    const floats = new Float32Array(words.buffer);
    const values = new Float32Array(pixels);
    const lnR = Math.log(ESCAPE_RADIUS);
    let minIter = Infinity;
    let maxIter = -Infinity;
    for (let p = 0; p < pixels; p++) {
      const word = words[3 * p];
      if (word >>> COUNT_BITS !== tag) {
        // The lost job may have carried an upload that later tiles would use.
        reset();
        throw new Error("GPU job lost");
      }
      const iterations = word - tag * 2 ** COUNT_BITS - 1;
      if (iterations >= maxIterations) {
        values[p] = Infinity;
        continue;
      }
      if (iterations < minIter) minIter = iterations;
      if (iterations > maxIter) maxIter = iterations;
      values[p] = payload.smoothColoring
        ? iterations -
          Math.log(
            Math.log(Math.hypot(floats[3 * p + 1], floats[3 * p + 2])) / lnR,
          ) /
            Math.LN2
        : iterations;
    }
    const escaped = maxIter >= 0;
    return {
      values,
      minIter: escaped ? minIter : null,
      maxIter: escaped ? maxIter : null,
      tier: TIER,
    };
  };

  return { renderValues };
}
