// What a tile should look like: the reference every output check judges
// against, so that accepted differences can never add up across changes.
//
//   truth   BigInt ground truth for every pixel (truth.mjs), at pixel spacing
//           <= 2^crossoverSpacingLog2 (truth.json), for exponent 2. The anchor
//           is visibly off from there on.
//   anchor  the pinned build (anchor.json) everywhere else, where it is nearly
//           always right and much faster to render than truth. It does have
//           mistakes, so output that looks different from it is judged again
//           with the disputed pixels computed exactly (output-check.mjs judgeOutput).
//   baseline  the build the candidate is compared with, only for perturbation
//           views whose budget outlives the stored reference orbit: the anchor
//           draws those wrong (LOG 2026-07-20).

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEEP_ZOOM_THRESHOLD, payloadArgs } from "./normalize.mjs";
import { readVariantMeta } from "./session.mjs";
import { sampleTruth, truthForPixels } from "./truth.mjs";

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readConfig = (name) =>
  JSON.parse(readFileSync(join(benchDir, name), "utf8"));

export const REFERENCES = ["auto", "anchor", "truth"];

/** The pinned anchor's config, after checking that the local artifact was
 * built from the pinned commit. */
export function readAnchor() {
  const anchor = readConfig("anchor.json");
  const { gitSha } = readVariantMeta(anchor.variant);
  if (!gitSha.startsWith(anchor.gitSha))
    throw new Error(
      `Anchor artifact "${anchor.variant}" was built from ${gitSha}, but ` +
        `anchor.json pins ${anchor.gitSha}; rebuild it: ` +
        `node src/build.mjs ${anchor.variant} --ref ${anchor.gitSha}`,
    );
  return anchor;
}

/** log2 of a tile's pixel spacing in the complex plane. */
export function spacingLog2(payload) {
  const zoom = payload.bounds.zoom + payload.zoomOffset;
  return Math.log2((200 / 128) * 4) - zoom - Math.log2(payload.imageWidth - 1);
}

const truthConfig = readConfig("truth.json");

// perturbation.rs MAX_ORBIT_LENGTH.
const MAX_ORBIT_LENGTH = 1 << 20;

/** Whether truth can be computed for this tile in reasonable time. */
export const hasTruth = (payload) =>
  payload.exponent >= 2 && payload.iterations <= truthConfig.maxIterations;

/** Which reference `auto` judges this tile by. */
export function referenceKind(payload) {
  const zoom = payload.bounds.zoom + payload.zoomOffset;
  if (payload.iterations > MAX_ORBIT_LENGTH && zoom >= DEEP_ZOOM_THRESHOLD)
    return "baseline";
  return payload.exponent === 2 &&
    hasTruth(payload) &&
    spacingLog2(payload) <= truthConfig.crossoverSpacingLog2
    ? "truth"
    : "anchor";
}

// The anchor predates the 2026-12-30 parse_decimal fix: it keeps only as many
// bits of a coordinate as its digits imply, which moves deep views by up to
// hundreds of pixels. Trailing zeros leave the value alone and make it keep
// them all.
function padCoordinate(text, zoom) {
  const [mantissa, exponent] = text.trim().split(/e/i);
  const padded =
    (mantissa.includes(".") ? mantissa : `${mantissa}.`) +
    "0".repeat(Math.ceil((zoom + 64) * Math.log10(2)));
  return exponent === undefined ? padded : `${padded}e${exponent}`;
}

/** Base64 float bytes, as the bench page returns them, to a Float32Array. */
export function decodeFloats(base64) {
  const bytes = Buffer.from(base64, "base64");
  return new Float32Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
  );
}

const render = async (page, index, args) =>
  decodeFloats(
    await page.evaluate((i, a) => window.getValues(i, a), index, args),
  );

/** Smoothed escape values (Infinity = interior) of the reference for a tile.
 * `anchor` and `baseline` are those builds' positions in the session's variant
 * list; `which` is one of REFERENCES. */
export async function referenceValues(
  page,
  { anchor, baseline },
  payload,
  which = "auto",
) {
  const kind = which === "auto" ? referenceKind(payload) : which;
  if (kind === "truth") {
    const rows = await sampleTruth(payload, { seed: truthConfig.seed });
    const values = new Float32Array(rows.length);
    for (const { pixel, value } of rows) values[pixel] = value;
    return { kind, values };
  }
  if (kind === "baseline")
    return {
      kind,
      values: await render(page, baseline, payloadArgs(payload)),
    };
  const zoom = payload.bounds.zoom + payload.zoomOffset;
  const args = payloadArgs({
    ...payload,
    originRe: padCoordinate(payload.originRe, zoom),
    originIm: padCoordinate(payload.originIm, zoom),
  });
  return { kind, values: await render(page, anchor, args) };
}

/** The reference with every pixel the candidate disagrees on set to its exact
 * value. Where the two agree there is nothing to settle, and computing only
 * the rest takes seconds instead of many minutes. */
export async function correctReference(payload, reference, candidate) {
  const disputed = [];
  for (let p = 0; p < candidate.length; p++)
    if (candidate[p] !== reference.values[p]) disputed.push(p);
  const values = reference.values.slice();
  for (const { pixel, value } of await truthForPixels(payload, disputed))
    values[pixel] = value;
  return { kind: "anchor, corrected", values };
}
