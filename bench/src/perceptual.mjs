// The output gate: would anyone looking at the picture see that it changed?
// (Ross, 2027-01-01; LOG entry of that date.)
//
// A tile is colored as the site would color it, once from the reference's
// escape values (reference.mjs) and once from the candidate's, and the two
// pictures are compared. Nothing is judged on the escape values themselves:
// a difference that does not show in the picture passes, however it arose.
//
// Comparing pixel by pixel is not enough. Near the boundary the colors are
// noise: any change in rounding gives every pixel there a new, equally valid
// color, and nobody can tell one draw of the noise from another. So each tile
// must pass three tests, which together say "the same picture, give or take a
// redraw of its noise":
//
//   specks   Pixels that stand out from what is around them: noticeably off its
//            average color (maxPixel) and by more than speckSpread times its
//            spread. In a smooth area that is any visible dot; in noise, none.
//            Thinly scattered dots move in a redraw but stay about as many, so
//            new and vanished ones are counted apart, and it fails when one
//            outnumbers the other by more than chance, or they form a patch.
//   tint     Average color of a window. Catches shifts, wrong bands and
//            filled-in areas.
//   texture  Color spread within a window, relative to the reference's.
//            Catches noise that got smoothed away, or added.
//
// A redraw moves a window's averages a little, by chance: by about (spread of
// the per-pixel differences) / sqrt(pixels). Tint and texture fail only when
// the change is both visible and more than `sigma` times that.
//
// Windows overlap by half, at two sizes: small ones find local damage, large
// ones find a faint tint over a wide area.
//
// Each tile is judged in several looks (see judgeTile): the site's default
// colors, and ten color cycles, which shows differences ten times smaller. An
// extreme enough setting makes any difference visible, so there is no look
// that settles it for every setting (LOG 2026-12-29).

import { toLab } from "./colors.mjs";
import { defaultColoring, paletteWindow } from "./visible.mjs";

// Calibrated 2027-01-01 (LOG). Lab distances, except where noted.
export const LIMITS = {
  maxPixel: 2.3,
  speckSpread: 5,
  // New minus vanished specks: this many, or speckSigma * sqrt(new + vanished).
  speckFloor: 4,
  speckSigma: 3,
  // Largest group of touching specks, in pixels.
  maxPatch: 6,
  maxTint: 1,
  sigma: 4,
  // Relative to the reference's spread, or to minSpread where that is small.
  maxTexture: 0.5,
  minSpread: 8,
};

const WINDOWS = [16, 48];
const SPECK_RADIUS = 2;

// Window start positions: half a window apart, the last flush with the edge.
function starts(length, size) {
  if (length <= size) return [0];
  const out = [];
  for (let at = 0; at < length - size; at += size / 2) out.push(at);
  return [...out, length - size];
}

// Whether `color` (a pixel p of some picture) stands out from the surroundings
// of p in `image`, p itself left out.
function standsOut(color, p, image, width, height) {
  const px = p % width;
  const py = (p - px) / width;
  let n = 0;
  let sum0 = 0;
  let sum1 = 0;
  let sum2 = 0;
  let squares = 0;
  const bottom = Math.min(height - 1, py + SPECK_RADIUS);
  const right = Math.min(width - 1, px + SPECK_RADIUS);
  for (let y = Math.max(0, py - SPECK_RADIUS); y <= bottom; y++)
    for (let x = Math.max(0, px - SPECK_RADIUS); x <= right; x++) {
      if (x === px && y === py) continue;
      const i = 3 * (y * width + x);
      n++;
      sum0 += image[i];
      sum1 += image[i + 1];
      sum2 += image[i + 2];
      squares += image[i] ** 2 + image[i + 1] ** 2 + image[i + 2] ** 2;
    }
  const distance = Math.hypot(
    color[3 * p] - sum0 / n,
    color[3 * p + 1] - sum1 / n,
    color[3 * p + 2] - sum2 / n,
  );
  const spread = Math.sqrt(
    Math.max(0, squares / n - (sum0 ** 2 + sum1 ** 2 + sum2 ** 2) / n ** 2),
  );
  return distance > Math.max(LIMITS.maxPixel, LIMITS.speckSpread * spread);
}

// Largest group of touching (8-connected) marked pixels.
function largestPatch(marked, width) {
  const left = new Set(marked);
  let largest = 0;
  for (const start of marked) {
    if (!left.delete(start)) continue;
    const stack = [start];
    let size = 0;
    while (stack.length > 0) {
      const p = stack.pop();
      size++;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const x = (p % width) + dx;
          const q = p + dy * width + dx;
          if (x >= 0 && x < width && left.delete(q)) stack.push(q);
        }
    }
    largest = Math.max(largest, size);
  }
  return largest;
}

/** Judges a candidate picture against the reference picture (RGBA bytes). */
export function comparePictures(reference, candidate, width) {
  if (reference.length !== candidate.length || reference.length === 0)
    return {
      pass: false,
      reasons: [`size ${candidate.length} bytes, expected ${reference.length}`],
    };
  const ref = toLab(reference);
  const cand = toLab(candidate);
  const total = ref.length / 3;
  const height = total / width;
  const diff = cand.map((v, i) => v - ref[i]);

  let noticeable = 0;
  const appeared = [];
  const vanished = [];
  for (let p = 0; p < total; p++) {
    const distance = Math.hypot(diff[3 * p], diff[3 * p + 1], diff[3 * p + 2]);
    if (distance <= LIMITS.maxPixel) continue;
    noticeable++;
    const isNew = (from, to) =>
      standsOut(to, p, from, width, height) &&
      !standsOut(from, p, from, width, height);
    if (isNew(ref, cand)) appeared.push(p);
    if (isNew(cand, ref)) vanished.push(p);
  }
  const patch = Math.max(
    largestPatch(appeared, width),
    largestPatch(vanished, width),
  );

  let tint = 0;
  let worstTint = null;
  let worstTexture = null;
  if (noticeable > 0 || diff.some((v) => v !== 0))
    for (const size of WINDOWS)
      for (const y of starts(height, size))
        for (const x of starts(width, size)) {
          const window = compareWindow(ref, cand, width, {
            x0: x,
            x1: Math.min(width, x + size),
            y0: y,
            y1: Math.min(height, y + size),
          });
          tint = Math.max(tint, window.tint);
          if (
            window.tint > LIMITS.maxTint &&
            window.tint > LIMITS.sigma * window.tintChance &&
            window.tint > (worstTint?.tint ?? 0)
          )
            worstTint = { ...window, x, y, size };
          if (
            window.texture > LIMITS.maxTexture &&
            window.textureSigmas > LIMITS.sigma &&
            window.texture > (worstTexture?.texture ?? 0)
          )
            worstTexture = { ...window, x, y, size };
        }

  const reasons = [];
  const excess = Math.abs(appeared.length - vanished.length);
  const allowed = Math.max(
    LIMITS.speckFloor,
    LIMITS.speckSigma * Math.sqrt(appeared.length + vanished.length),
  );
  if (excess > allowed)
    reasons.push(
      `${appeared.length} new specks, ${vanished.length} gone ` +
        `(limit ${Math.floor(allowed)} apart)`,
    );
  if (patch > LIMITS.maxPatch)
    reasons.push(`a patch of ${patch} px (limit ${LIMITS.maxPatch})`);
  const where = ({ x, y, size }) => `${size} px at ${x},${y}`;
  if (worstTint)
    reasons.push(
      `color shifted by ${worstTint.tint.toFixed(1)} over ${where(worstTint)}`,
    );
  if (worstTexture)
    reasons.push(
      `texture changed by ${(worstTexture.texture * 100).toFixed(0)}% ` +
        `over ${where(worstTexture)}`,
    );
  return {
    pass: reasons.length === 0,
    reasons,
    noticeable: noticeable / total,
    appeared: appeared.length,
    vanished: vanished.length,
    patch,
    tint,
  };
}

// How much one window's average color and color spread changed, and how much
// of that chance explains.
function compareWindow(ref, cand, width, { x0, x1, y0, y1 }) {
  const n = (x1 - x0) * (y1 - y0);
  const mean = [0, 0, 0];
  const shift = [0, 0, 0];
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++)
      for (let c = 0; c < 3; c++) {
        const i = 3 * (y * width + x) + c;
        mean[c] += ref[i] / n;
        shift[c] += (cand[i] - ref[i]) / n;
      }
  // Per pixel: squared distance from the average color, in each picture.
  let squares = 0;
  let before = 0;
  let after = 0;
  let changeSquares = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      let r = 0;
      let k = 0;
      for (let c = 0; c < 3; c++) {
        const i = 3 * (y * width + x) + c;
        r += (ref[i] - mean[c]) ** 2;
        k += (cand[i] - mean[c] - shift[c]) ** 2;
        squares += (cand[i] - ref[i] - shift[c]) ** 2;
      }
      before += r / n;
      after += k / n;
      changeSquares += (k - r) ** 2 / n;
    }
  const change = Math.abs(after - before);
  const changeChance = Math.sqrt(Math.max(0, changeSquares - change ** 2) / n);
  return {
    tint: Math.hypot(...shift),
    tintChance: Math.sqrt(squares / n / n),
    texture:
      Math.abs(Math.sqrt(after) - Math.sqrt(before)) /
      Math.max(Math.sqrt(before), LIMITS.minSpread),
    textureSigmas: change / (changeChance + 1e-9),
  };
}

const encode = (values) =>
  Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString(
    "base64",
  );

/** Judges one tile's escape values against the reference's.
 *
 * `coloringIndex` is the variant whose recolor_tile draws both pictures: a
 * build everyone trusts, never the candidate. `drawn`, for a candidate whose
 * own coloring code is under test, is the picture it drew of the tile with the
 * colors in `drawnColoring`; it must match a trusted drawing of the same
 * values. */
export async function judgeTile(
  page,
  { coloringIndex, reference, candidate, width, drawn, drawnColoring },
) {
  if (reference.length !== candidate.length)
    return {
      pass: false,
      reasons: [`${candidate.length} values, expected ${reference.length}`],
      looks: {},
    };
  const color = async (values, coloring) =>
    Buffer.from(
      await page.evaluate(
        (i, v, c) => window.recolorBase64(i, v, c),
        coloringIndex,
        encode(values),
        coloring,
      ),
      "base64",
    );
  const fitted = defaultColoring(paletteWindow(reference, width));
  const looks = {};
  for (const [name, coloring] of [
    ["default", fitted],
    ["10 cycles", { ...fitted, colorDensity: 10 }],
  ])
    looks[name] = comparePictures(
      await color(reference, coloring),
      await color(candidate, coloring),
      width,
    );
  if (drawn)
    looks["own coloring"] = comparePictures(
      await color(candidate, drawnColoring),
      drawn,
      width,
    );
  const reasons = Object.entries(looks).flatMap(([name, look]) =>
    look.reasons.map((reason) => `${name}: ${reason}`),
  );
  return { pass: reasons.length === 0, reasons, looks };
}

/** One line for a judged tile. `notes` are drift signals (drift.mjs), which
 * never decide. */
export function formatVerdict(label, verdict, referenceKind, notes = []) {
  const look = verdict.looks.default;
  const summary = look
    ? ` - ${(look.noticeable * 100).toFixed(2)}% of pixels recolored, ` +
      `specks +${look.appeared}/-${look.vanished}, tint ${look.tint.toFixed(2)}`
    : "";
  return (
    `${label} (vs ${referenceKind}): ` +
    `${verdict.pass ? "looks the same" : "LOOKS DIFFERENT"}${summary}` +
    (verdict.pass ? "" : ` [${verdict.reasons.join("; ")}]`) +
    notes.map((note) => `\n    note: ${note}`).join("")
  );
}
