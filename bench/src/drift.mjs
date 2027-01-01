// Drift signals: how a tile's escape values differ statistically from the
// reference's. Report only. The gate is perceptual.mjs, and nothing here can
// fail a run; but a bias too small to see can still be a bug worth knowing
// about, so the checks print these as notes. (The multiplier bias of LOG
// 2026-11-18 first showed up as a sign imbalance.)
//
// This was the pass/fail "statistical-equivalence tier" from 2026-07-10 to
// 2027-01-01. Its limits are unchanged since they were calibrated on hardware
// FMA, and mean "more than a change in rounding explains":
//   flip imbalance   escaper <-> interior flips mostly one way. Rounding flips
//                    both ways equally; filling an area does not.
//   sign imbalance   the same for the sign of value differences: a shift.
//   flip blob        largest 4-connected group of flipped pixels.
//   calm violations  a flip or a difference over 1 iteration where the
//                    reference is smooth (3x3 neighborhood spanning < 1).
//   quantile drift, tile KS, block KS   escaper-value distribution, over the
//                    tile and per 16x16 block. Central quantiles only, see
//                    QUANTILES.
//   interior delta   share of interior pixels, over the tile and per block.

const LIMITS = {
  flipImbalanceFloor: 4,
  flipImbalanceSigma: 3,
  signImbalanceFloor: 16,
  signImbalanceSigma: 4,
  maxFlipBlobPx: 24,
  calmViolationFloor: 8,
  calmViolationFraction: 0.0005,
  maxQuantileDrift: 0.015,
  maxTileKs: 0.01,
  maxBlockKs: 0.25,
  maxInteriorDelta: 0.005,
  maxBlockInteriorDelta: 0.15,
};

const BLOCK_SIZE = 16;
const MIN_TILE_ESCAPERS = 100; // below this, distribution axes are skipped
const MIN_BLOCK_ESCAPERS = 64;
const SUSPICIOUS_DELTA = 1.0; // |delta| above this needs a chaotic excuse
const CALM_RANGE = 1.0; // 3x3 anchor range below this = smooth gradient
const CALM_MIN_FINITE = 6; // fewer finite neighbors = interior-embedded, exempt
// Central quantiles only: the escaper distribution's tail is sparse and
// steep (long-orbit boundary pixels), so tail quantiles are rank-fragile
// under legitimate re-roll membership churn - a net handful of
// escaper<->interior flips moved a holdout z7 view's p95 by 5% while KS
// stayed at 0.0045. Tail integrity is covered by KS, sign balance, and the
// flip axes; the central quantiles catch symmetric spread changes those
// miss.
const QUANTILES = [0.25, 0.5, 0.75];

function quantile(sorted, q) {
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// max CDF distance between two sorted arrays (two-sample KS statistic).
// Ties must be consumed on both sides before measuring - nosmooth tiles have
// integer values with huge tie groups, and advancing one side at a time
// reads a tie group as spurious CDF distance (identical arrays would score
// tieGroup/n instead of 0).
function ksStat(a, b) {
  let i = 0;
  let j = 0;
  let max = 0;
  while (i < a.length && j < b.length) {
    const value = Math.min(a[i], b[j]);
    while (i < a.length && a[i] === value) i++;
    while (j < b.length && b[j] === value) j++;
    const d = Math.abs(i / a.length - j / b.length);
    if (d > max) max = d;
  }
  return max;
}

/** Compares two tiles' escape values (Float32Array, Infinity = interior).
 * `signals` lists every limit exceeded, worded for a reader. */
export function measureDrift(a, b, width) {
  const total = a.length;
  const height = total / width;

  const anchorIsCalm = (x, y) => {
    let min = Infinity;
    let max = -Infinity;
    let finite = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const v = a[ny * width + nx];
        if (!Number.isFinite(v)) continue;
        finite++;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    return finite >= CALM_MIN_FINITE && max - min < CALM_RANGE;
  };

  let diffCount = 0;
  let maxAbsDelta = 0;
  let flipsToInterior = 0;
  let flipsToEscaper = 0;
  let interiorA = 0;
  let interiorB = 0;
  let signPos = 0;
  let signNeg = 0;
  let calmViolations = 0;
  const flipMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const va = a[i];
    const vb = b[i];
    const aInterior = !Number.isFinite(va);
    const bInterior = !Number.isFinite(vb);
    if (aInterior) interiorA++;
    if (bInterior) interiorB++;
    if (aInterior && bInterior) continue;
    if (aInterior !== bInterior) {
      diffCount++;
      flipMask[i] = 1;
      if (bInterior) flipsToInterior++;
      else flipsToEscaper++;
      if (anchorIsCalm(i % width, Math.floor(i / width))) calmViolations++;
      continue;
    }
    if (va !== vb) {
      diffCount++;
      const delta = Math.abs(va - vb);
      if (delta > maxAbsDelta) maxAbsDelta = delta;
      if (vb > va) signPos++;
      else signNeg++;
      if (
        delta > SUSPICIOUS_DELTA &&
        anchorIsCalm(i % width, Math.floor(i / width))
      ) {
        calmViolations++;
      }
    }
  }
  const flips = flipsToInterior + flipsToEscaper;

  // largest 4-connected component of FLIP pixels (value-only diffs are
  // ubiquitous under rounding drift, so blobs are only meaningful on flips)
  let maxFlipBlob = 0;
  if (flips > 0) {
    const seen = new Uint8Array(total);
    const stack = [];
    for (let start = 0; start < total; start++) {
      if (!flipMask[start] || seen[start]) continue;
      let size = 0;
      stack.push(start);
      seen[start] = 1;
      while (stack.length > 0) {
        const index = stack.pop();
        size++;
        const x = index % width;
        const y = (index - x) / width;
        for (const [nx, ny] of [
          [x - 1, y],
          [x + 1, y],
          [x, y - 1],
          [x, y + 1],
        ]) {
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const neighbor = ny * width + nx;
          if (flipMask[neighbor] && !seen[neighbor]) {
            seen[neighbor] = 1;
            stack.push(neighbor);
          }
        }
      }
      if (size > maxFlipBlob) maxFlipBlob = size;
    }
  }

  // escaper-value distribution stability: tile-wide quantiles + KS
  const finiteA = [];
  const finiteB = [];
  for (let i = 0; i < total; i++) {
    if (Number.isFinite(a[i])) finiteA.push(a[i]);
    if (Number.isFinite(b[i])) finiteB.push(b[i]);
  }
  finiteA.sort((x, y) => x - y);
  finiteB.sort((x, y) => x - y);
  let maxQuantileDrift = 0;
  let tileKs = 0;
  if (
    finiteA.length >= MIN_TILE_ESCAPERS &&
    finiteB.length >= MIN_TILE_ESCAPERS
  ) {
    for (const q of QUANTILES) {
      const qa = quantile(finiteA, q);
      const qb = quantile(finiteB, q);
      const drift = Math.abs(qb - qa) / Math.max(Math.abs(qa), 1);
      if (drift > maxQuantileDrift) maxQuantileDrift = drift;
    }
    tileKs = ksStat(finiteA, finiteB);
  }

  // per-block band structure: interior-fraction delta + block KS
  let maxBlockInteriorDelta = 0;
  let maxBlockKs = 0;
  for (let by = 0; by < height; by += BLOCK_SIZE) {
    for (let bx = 0; bx < width; bx += BLOCK_SIZE) {
      const blockA = [];
      const blockB = [];
      let blockInteriorA = 0;
      let blockInteriorB = 0;
      let count = 0;
      for (let y = by; y < Math.min(by + BLOCK_SIZE, height); y++) {
        for (let x = bx; x < Math.min(bx + BLOCK_SIZE, width); x++) {
          const i = y * width + x;
          count++;
          if (Number.isFinite(a[i])) blockA.push(a[i]);
          else blockInteriorA++;
          if (Number.isFinite(b[i])) blockB.push(b[i]);
          else blockInteriorB++;
        }
      }
      const interiorDelta = Math.abs(blockInteriorB - blockInteriorA) / count;
      if (interiorDelta > maxBlockInteriorDelta) {
        maxBlockInteriorDelta = interiorDelta;
      }
      if (
        blockA.length >= MIN_BLOCK_ESCAPERS &&
        blockB.length >= MIN_BLOCK_ESCAPERS
      ) {
        blockA.sort((x, y) => x - y);
        blockB.sort((x, y) => x - y);
        const ks = ksStat(blockA, blockB);
        if (ks > maxBlockKs) maxBlockKs = ks;
      }
    }
  }

  const flipImbalance = Math.abs(flipsToInterior - flipsToEscaper);
  const flipAllowance = Math.max(
    LIMITS.flipImbalanceFloor,
    LIMITS.flipImbalanceSigma * Math.sqrt(flips),
  );
  const signCount = signPos + signNeg;
  const signImbalance = Math.abs(signPos - signNeg);
  const signAllowance = Math.max(
    LIMITS.signImbalanceFloor,
    LIMITS.signImbalanceSigma * Math.sqrt(signCount),
  );
  const calmAllowance = Math.max(
    LIMITS.calmViolationFloor,
    LIMITS.calmViolationFraction * total,
  );
  const interiorDelta = Math.abs(interiorB - interiorA) / total;

  const reasons = [];
  if (flipImbalance > flipAllowance) {
    reasons.push(
      `flip imbalance ${flipsToInterior}->interior/${flipsToEscaper}->escaper ` +
        `(|Δ| ${flipImbalance} > ${flipAllowance.toFixed(0)}): one-directional, not a re-roll`,
    );
  }
  if (signImbalance > signAllowance) {
    reasons.push(
      `delta sign imbalance +${signPos}/-${signNeg} ` +
        `(|Δ| ${signImbalance} > ${signAllowance.toFixed(0)}): systematic shift, not rounding noise`,
    );
  }
  if (maxFlipBlob > LIMITS.maxFlipBlobPx) {
    reasons.push(
      `largest flip blob ${maxFlipBlob} px (limit ${LIMITS.maxFlipBlobPx}): contiguous fill`,
    );
  }
  if (calmViolations > calmAllowance) {
    reasons.push(
      `${calmViolations} large changes in smooth regions (limit ${calmAllowance.toFixed(0)})`,
    );
  }
  if (maxQuantileDrift > LIMITS.maxQuantileDrift) {
    reasons.push(
      `quantile drift ${(maxQuantileDrift * 100).toFixed(2)}% ` +
        `(limit ${LIMITS.maxQuantileDrift * 100}%)`,
    );
  }
  if (tileKs > LIMITS.maxTileKs) {
    reasons.push(`tile KS ${tileKs.toFixed(4)} (limit ${LIMITS.maxTileKs})`);
  }
  if (maxBlockKs > LIMITS.maxBlockKs) {
    reasons.push(
      `block KS ${maxBlockKs.toFixed(3)} (limit ${LIMITS.maxBlockKs})`,
    );
  }
  if (interiorDelta > LIMITS.maxInteriorDelta) {
    reasons.push(
      `interior fraction Δ ${(interiorDelta * 100).toFixed(3)}% ` +
        `(limit ${LIMITS.maxInteriorDelta * 100}%)`,
    );
  }
  if (maxBlockInteriorDelta > LIMITS.maxBlockInteriorDelta) {
    reasons.push(
      `block interior Δ ${(maxBlockInteriorDelta * 100).toFixed(1)}% ` +
        `(limit ${LIMITS.maxBlockInteriorDelta * 100}%)`,
    );
  }

  return {
    signals: reasons,
    diffCount,
    diffFraction: diffCount / total,
    maxAbsDelta,
    flips,
    flipsToInterior,
    flipsToEscaper,
    flipImbalance,
    signPos,
    signNeg,
    maxFlipBlob,
    calmViolations,
    maxQuantileDrift,
    tileKs,
    maxBlockKs,
    interiorDelta,
    maxBlockInteriorDelta,
  };
}
