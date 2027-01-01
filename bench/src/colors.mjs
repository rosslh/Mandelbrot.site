// Perceptual color math for rendered images (RGBA bytes): CIE Lab, where the
// straight-line distance between two colors (CIE76) approximates how different
// they look. 1 is about the smallest step anyone can see between two large
// patches side by side, 2.3 the usual just-noticeable difference.

const toLinear = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

const labCurve = (t) =>
  t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116;

/** RGBA bytes -> L, a, b triples. Alpha is ignored: tiles are opaque. */
export function toLab(rgba) {
  const out = new Float64Array((rgba.length / 4) * 3);
  for (let p = 0; p < rgba.length / 4; p++) {
    const r = toLinear[rgba[4 * p]];
    const g = toLinear[rgba[4 * p + 1]];
    const b = toLinear[rgba[4 * p + 2]];
    const x = labCurve(
      (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047,
    );
    const y = labCurve(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
    const z = labCurve(
      (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883,
    );
    out[3 * p] = 116 * y - 16;
    out[3 * p + 1] = 500 * (x - y);
    out[3 * p + 2] = 200 * (y - z);
  }
  return out;
}

/** Average color (Lab) of each block x block square of an RGBA image, for
 * comparing what two renderers drew without their pixel noise. */
export function blockMeans(rgba, width, block) {
  const image = toLab(rgba);
  const columns = Math.ceil(width / block);
  const rows = Math.ceil(image.length / 3 / width / block);
  const sums = Array.from({ length: columns * rows }, () => [0, 0, 0, 0]);
  for (let p = 0; p < image.length / 3; p++) {
    const x = p % width;
    const y = (p - x) / width;
    const sum = sums[Math.floor(y / block) * columns + Math.floor(x / block)];
    for (let c = 0; c < 3; c++) sum[c] += image[3 * p + c];
    sum[3]++;
  }
  return sums.map(([l, a, b, n]) => [l / n, a / n, b / n]);
}

/** CIE76 distance between two Lab colors. */
export const colorDistance = (a, b) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
