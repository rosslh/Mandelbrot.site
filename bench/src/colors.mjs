// Color distances between rendered images (RGBA bytes), for judging what a
// person would see of the difference.

// CIE76 distances in Lab: 2.3 is the usual just-noticeable difference for two
// large patches side by side, 10 is plain at a glance.
const NOTICEABLE = 2.3;
const OBVIOUS = 10;
// Box radius for the "local average" columns: isolated pixels that trade
// places in a noisy region average out, a shift or a fill does not.
const BLUR_RADIUS = 2;

const toLinear = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

// RGBA bytes -> linear-light RGB triples, box-averaged over `radius`.
function linearImage(rgba, width, radius) {
  const height = rgba.length / 4 / width;
  const out = new Float64Array(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let n = 0;
      const sum = [0, 0, 0];
      for (let j = -radius; j <= radius; j++)
        for (let i = -radius; i <= radius; i++) {
          const nx = x + i;
          const ny = y + j;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          n++;
          const p = 4 * (ny * width + nx);
          for (let c = 0; c < 3; c++) sum[c] += toLinear[rgba[p + c]];
        }
      for (let c = 0; c < 3; c++) out[3 * (y * width + x) + c] = sum[c] / n;
    }
  return out;
}

function lab(image, p) {
  const r = image[3 * p];
  const g = image[3 * p + 1];
  const b = image[3 * p + 2];
  const f = (t) =>
    t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116;
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function distances(a, b) {
  const out = new Float64Array(a.length / 3);
  for (let p = 0; p < out.length; p++) {
    const [l1, a1, b1] = lab(a, p);
    const [l2, a2, b2] = lab(b, p);
    out[p] = Math.hypot(l1 - l2, a1 - a2, b1 - b2);
  }
  return out;
}

const share = (values, threshold) =>
  values.reduce((n, v) => n + (v > threshold), 0) / values.length;

/** Shares of pixels whose color differs from truth's: noticeably, obviously,
 * and noticeably after averaging each pixel with its neighborhood. */
export function compareColors(truthRgba, rgba, width) {
  const single = distances(
    linearImage(truthRgba, width, 0),
    linearImage(rgba, width, 0),
  );
  const local = distances(
    linearImage(truthRgba, width, BLUR_RADIUS),
    linearImage(rgba, width, BLUR_RADIUS),
  );
  return {
    noticeable: share(single, NOTICEABLE),
    obvious: share(single, OBVIOUS),
    localNoticeable: share(local, NOTICEABLE),
    localObvious: share(local, OBVIOUS),
  };
}

/** Average color (Lab) of each block x block square of an RGBA image, for
 * comparing what two renderers drew without their pixel noise. */
export function blockMeans(rgba, width, block) {
  const image = linearImage(rgba, width, 0);
  const columns = Math.ceil(width / block);
  const rows = Math.ceil(image.length / 3 / width / block);
  const sums = Array.from({ length: columns * rows }, () => [0, 0, 0, 0]);
  for (let p = 0; p < image.length / 3; p++) {
    const x = p % width;
    const y = (p - x) / width;
    const sum = sums[Math.floor(y / block) * columns + Math.floor(x / block)];
    lab(image, p).forEach((value, c) => (sum[c] += value));
    sum[3]++;
  }
  return sums.map(([l, a, b, n]) => [l / n, a / n, b / n]);
}

/** CIE76 distance between two Lab colors. */
export const colorDistance = (a, b) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
