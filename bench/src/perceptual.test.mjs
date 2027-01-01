// What the output gate must let through and what it must catch, on made-up
// pictures: a smooth gradient on the left half, noise on the right, as in a
// tile that straddles the boundary.

import assert from "node:assert/strict";
import { test } from "node:test";
import { comparePictures } from "./perceptual.mjs";

const SIZE = 200;
const EDGE = SIZE / 2;

// Deterministic noise: a different draw for each seed.
function noise(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function picture(seed, change = (x, y, color) => color) {
  const random = noise(seed);
  const out = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const draw = [random(), random(), random()];
      const color =
        x < EDGE
          ? [60 + x / 2, 90 + y / 4, 140]
          : draw.map((value) => 40 + 160 * value);
      out.set([...change(x, y, color), 255], 4 * (y * SIZE + x));
    }
  return out;
}

const reference = picture(1);
const compare = (candidate) => comparePictures(reference, candidate, SIZE);
const inside = (x, y, left, top, size) =>
  x >= left && x < left + size && y >= top && y < top + size;
const brighten = (amount) => (color) => color.map((v) => v + amount);

const same = (name, candidate) =>
  test(`lets through ${name}`, () => {
    const result = compare(candidate);
    assert.ok(result.pass, result.reasons?.join("; "));
  });
const different = (name, candidate) =>
  test(`catches ${name}`, () => assert.ok(!compare(candidate).pass));

same("an identical picture", reference);
for (const seed of [2, 3, 4, 5, 6])
  same(`another draw of the noise (${seed})`, picture(seed));
same(
  "a one-level change everywhere",
  picture(1, (x, y, c) => brighten(1)(c)),
);
same(
  "a couple of stray pixels",
  picture(1, (x, y, c) =>
    (x === 30 && y === 40) || (x === 70 && y === 90) ? [0, 0, 0] : c,
  ),
);

different(
  "a faint tint over everything",
  picture(1, (x, y, c) => brighten(8)(c)),
);
different(
  "a tint over the noise, redrawn",
  picture(2, (x, y, c) => (x < EDGE ? c : brighten(20)(c))),
);
different(
  "a small filled-in square in the smooth area",
  picture(1, (x, y, c) => (inside(x, y, 50, 50, 3) ? [0, 0, 0] : c)),
);
different(
  "a filled-in square in the noise, redrawn",
  picture(2, (x, y, c) => (inside(x, y, 140, 60, 10) ? [0, 0, 0] : c)),
);
different(
  "scattered stray pixels",
  picture(1, (x, y, c) => (x % 20 === 5 && y % 20 === 5 ? [255, 255, 255] : c)),
);
different(
  "noise that was smoothed away",
  picture(1, (x, y, c) => (x < EDGE ? c : [120, 120, 120])),
);
different(
  "noise where there was none",
  picture(1, (x, y, c) =>
    x < EDGE ? c.map((v, i) => v + ((x * 7 + y * 13 + i * 5) % 31) - 15) : c,
  ),
);
different(
  "a tile edge gone wrong",
  picture(1, (x, y, c) => (y >= SIZE - 2 ? [0, 0, 0] : c)),
);
different("a picture of another size", reference.subarray(0, SIZE * 4));
