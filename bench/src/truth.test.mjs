// The exact iteration against plain f64 on shallow points whose orbits escape
// quickly, where f64 is accurate too: every exponent, both smoothing modes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { caseToWasmArgs } from "./normalize.mjs";
import { frame, truthForPixel } from "./truth.mjs";

const SIZE = 24;
const ITERATIONS = 40;

function inFloats(re, im, exponent, smooth) {
  let [x, y] = [re, im];
  let i = 0;
  for (; i < ITERATIONS && x * x + y * y < 9; i++) {
    let [a, b] = [1, 0];
    for (let k = 0; k < exponent; k++) [a, b] = [a * x - b * y, a * y + b * x];
    [x, y] = [a + re, b + im];
  }
  if (i === ITERATIONS) return Infinity;
  return smooth
    ? i -
        Math.log(Math.log(Math.hypot(x, y)) / Math.log(3)) / Math.log(exponent)
    : i;
}

for (const exponent of [2, 3, 4, 6, 7, 52])
  for (const smoothColoring of [true, false])
    test(`matches f64 at exponent ${exponent}, smooth ${smoothColoring}`, () => {
      const [payload] = caseToWasmArgs(
        { re: "-0.3", im: "0.2", zoom: 2, iterations: ITERATIONS },
        { exponent, smoothColoring, tileSize: SIZE },
      );
      const f = frame(payload);
      const real = (v) => Number(v) / 2 ** f.bits;
      let escaped = 0;
      for (let p = 0; p < SIZE * SIZE; p++) {
        const at = (min, max, k) =>
          real(min) + ((real(max) - real(min)) * k) / (SIZE - 1);
        const expected = inFloats(
          -0.3 + at(f.xMin, f.xMax, p % SIZE),
          0.2 + at(f.yMin, f.yMax, Math.floor(p / SIZE)),
          exponent,
          smoothColoring,
        );
        const actual = truthForPixel(f, p);
        if (expected === Infinity) assert.equal(actual, Infinity);
        else {
          escaped++;
          assert.ok(
            Math.abs(actual - expected) < 1e-3,
            `pixel ${p}: ${actual}, f64 ${expected}`,
          );
        }
      }
      assert.ok(escaped > 50);
    });
