// The output check behind pixel-check and validate --pixel-check: renders
// each case with two wasm builds and decides whether the candidate's output is
// acceptable.
//
// By default that means nobody could see a difference from the reference
// (perceptual.mjs, reference.mjs). The reference is fixed, never the build the
// candidate came from, so accepted differences cannot add up over time. Output
// that looks different from the anchor still passes when exact arithmetic says
// it is right (Ross, 2027-01-01): see judgeOutput.
//
// With `exact`, the two builds' pictures must be byte-identical instead: for a
// change that should not touch output at all, where any difference is news.

import { measureDrift } from "./drift.mjs";
import { caseToWasmArgs } from "./normalize.mjs";
import { formatVerdict, judgeTile } from "./perceptual.mjs";
import {
  correctReference,
  decodeFloats,
  hasTruth,
  readAnchor,
  referenceValues,
} from "./reference.mjs";
import { readVariantMeta, startSession } from "./session.mjs";

const describe = (name) =>
  `${name} @${readVariantMeta(name).gitSha.slice(0, 7)}`;

const drawTile = async (page, index, args) =>
  Buffer.from(
    await page.evaluate((i, a) => window.getTile(i, a), index, args),
    "base64",
  );

/** The recolor_tile options that reproduce a case's own rendered colors. */
function drawnColoring(payload) {
  return {
    palette: payload.colorScheme,
    reverseColors: payload.reverseColors,
    shiftHueAmount: payload.shiftHueAmount,
    saturateAmount: payload.saturateAmount,
    lightenAmount: payload.lightenAmount,
    colorSpace: payload.colorSpace,
    paletteMinIter: payload.paletteMinIter,
    paletteMaxIter: payload.paletteMaxIter,
    colorDensity: 1,
  };
}

/** Judges one tile's escape values against its reference. When they look
 * different from the anchor, exact values settle the pixels the two disagree
 * on: a visible change is fine if it is a correction. `indexes` are the positions of `baseline` and `anchor` in the
 * session's variants, `drawing` the optional own-coloring fields of judgeTile.
 * Returns the verdict with the reference that decided it. */
export async function judgeOutput(
  page,
  indexes,
  payload,
  candidate,
  { which = "auto", drawing = {} } = {},
) {
  const judge = async (reference) => {
    const verdict = await judgeTile(page, {
      coloringIndex: indexes.baseline,
      reference: reference.values,
      candidate,
      width: payload.imageWidth,
      ...drawing,
    });
    return { ...verdict, reference };
  };
  const reference = await referenceValues(page, indexes, payload, which);
  const first = await judge(reference);
  const settled = first.pass || which !== "auto" || reference.kind !== "anchor";
  if (settled || !hasTruth(payload)) return first;
  const second = await judge(
    await correctReference(payload, reference, candidate),
  );
  return { ...second, correctsAnchor: second.pass };
}

/** The line to print for a judged tile. */
export function describeVerdict(label, verdict, candidate, width) {
  const { reference, correctsAnchor } = verdict;
  const { signals } = measureDrift(reference.values, candidate, width);
  return (
    formatVerdict(label, verdict, reference.kind, signals) +
    (correctsAnchor
      ? "\n    looks different from the anchor, which is wrong here"
      : "")
  );
}

async function checkExact(page, args) {
  const [a, b] = [await drawTile(page, 0, args), await drawTile(page, 1, args)];
  if (a.equals(b)) return { pass: true, line: "identical" };
  if (a.length !== b.length)
    return { pass: false, line: `DIFFERS - ${a.length} vs ${b.length} bytes` };
  let pixels = 0;
  let worst = 0;
  for (let i = 0; i < a.length; i += 4) {
    let most = 0;
    for (let c = 0; c < 4; c++)
      most = Math.max(most, Math.abs(a[i + c] - b[i + c]));
    if (most > 0) pixels++;
    worst = Math.max(worst, most);
  }
  return {
    pass: false,
    line: `DIFFERS - ${pixels}/${a.length / 4} pixels, max channel difference ${worst}`,
  };
}

/** Checks `candidate` on every case and prints a line for each. Returns the
 * ids of the cases that failed. */
export async function checkOutput({
  baseline,
  candidate,
  cases,
  defaults,
  exact = false,
}) {
  if (cases.length === 0) throw new Error("No case to check");
  // Check that every build is there before starting a browser.
  const builds = `${describe(candidate)} against ${describe(baseline)}`;
  const variants = [baseline, candidate];
  if (exact) console.log(`Exact check: ${builds}\n`);
  else {
    const anchor = readAnchor();
    variants.push(anchor.variant);
    console.log(
      `Perceptual check: ${describe(candidate)}, colored by ` +
        `${describe(baseline)}; anchor @${anchor.gitSha.slice(0, 7)}\n`,
    );
  }

  const failing = [];
  const session = await startSession(variants);
  const { page } = session;
  try {
    for (const benchCase of cases) {
      const [payload, args] = caseToWasmArgs(benchCase, defaults);
      if (exact) {
        const { pass, line } = await checkExact(page, args);
        console.log(`${benchCase.id}: ${line}`);
        if (!pass) failing.push(benchCase.id);
        continue;
      }
      const values = decodeFloats(
        await page.evaluate((a) => window.getValues(1, a), args),
      );
      const drawing = {
        drawn: await drawTile(page, 1, args),
        drawnColoring: drawnColoring(payload),
      };
      const verdict = await judgeOutput(
        page,
        { baseline: 0, anchor: 2 },
        payload,
        values,
        { drawing },
      );
      console.log(
        describeVerdict(benchCase.id, verdict, values, payload.imageWidth),
      );
      if (!verdict.pass) failing.push(benchCase.id);
    }
  } finally {
    await session.close();
  }

  const kind = exact ? "differ" : "look different from the reference";
  console.log(
    failing.length > 0
      ? `\n${failing.length}/${cases.length} cases ${kind}: ${failing.join(", ")}`
      : `\nAll ${cases.length} cases ${exact ? "byte-identical" : "look the same as the reference"}.`,
  );
  return failing;
}
