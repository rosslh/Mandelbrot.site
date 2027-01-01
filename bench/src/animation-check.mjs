// Compares zoom animations made by different builds of the client: how long
// they take, how far their frames are from a heavily oversampled reference,
// and how much they flicker. Run it for any change to the animation renderer.
//
// Usage: node src/animation-check.mjs <name>[,<name>...] [options]
//   Names are artifacts from build-dist.mjs. The first one also makes the
//   reference, by rendering the same video several times as large and
//   averaging it down.
//   --view re=..&im=..&z=..&i=..  the target view, as in the site's URL
//   --size 640x360   --duration 3.5   --fps 30   --kind in|out
//   --colors steady|adaptive (adaptive has no usable reference: the palette
//                    is fitted to the size of the video)
//   --decoded        compare the finished video's frames, which compression
//                    changes, instead of the frames handed to the encoder
//   --reference 4    how many times as large the reference is rendered
//   --time-only      skip the reference and only time each build
//   --rounds 1       timing rounds; builds take turns, the fastest one counts
//
// error:   mean difference from the reference, in color levels (0-255).
// flicker: mean change of that difference from one frame to the next, so
//          movement and color changes that belong in the video don't count.
//          "worst" is the worst frame.

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import puppeteer from "puppeteer";
import { startServer } from "./server.mjs";

const RUN_SECONDS = 120;
const ARTIFACTS = fileURLToPath(new URL("../artifacts/", import.meta.url));

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    view: {
      type: "string",
      // Fully equalized, so the palette doesn't depend on the video's size.
      default:
        "re=-0.7436438870371587&im=0.1318259042053119&z=10&i=600&pmap=100",
    },
    size: { type: "string", default: "640x360" },
    duration: { type: "string", default: "3.5" },
    fps: { type: "string", default: "30" },
    kind: { type: "string", default: "in" },
    colors: { type: "string", default: "steady" },
    decoded: { type: "boolean", default: false },
    reference: { type: "string", default: "4" },
    "time-only": { type: "boolean", default: false },
    rounds: { type: "string", default: "1" },
  },
});
const names = (positionals[0] ?? "").split(",").filter(Boolean);
if (names.length === 0) {
  console.error("Usage: node src/animation-check.mjs <name>[,<name>...]");
  process.exit(1);
}
const [width, height] = options.size.split("x").map(Number);

/** Runs in the page before the client: keeps the pixels of every frame handed
 * to the encoder, averaged down by `scale` in linear light. */
function captureFrames(scale, capture) {
  HTMLAnchorElement.prototype.click = () => {};
  const createObjectURL = URL.createObjectURL;
  URL.createObjectURL = (source) => {
    if (source.type?.startsWith("video")) {
      window.finishedVideo = source;
    }
    return createObjectURL.call(URL, source);
  };
  if (!capture) {
    return;
  }
  const toLinear = Float32Array.from({ length: 256 }, (_, byte) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const shrink = ({ data, width, height }) => {
    const w = width / scale;
    const h = height / scale;
    const sums = new Float32Array(w * h * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const from = (y * width + x) * 4;
        const to = (Math.floor(y / scale) * w + Math.floor(x / scale)) * 3;
        for (let c = 0; c < 3; c++) {
          sums[to + c] += toLinear[data[from + c]];
        }
      }
    }
    const bytes = new Uint8Array(sums.length);
    for (let i = 0; i < sums.length; i++) {
      const c = sums[i] / scale ** 2;
      bytes[i] = Math.round(
        255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055),
      );
    }
    return bytes;
  };
  const pixels = new WeakMap();
  const frames = new Map();
  window.capturedFrames = frames;
  const create = window.createImageBitmap;
  window.createImageBitmap = async (source, ...rest) => {
    const bitmap = await create(source, ...rest);
    if (source instanceof ImageData) {
      pixels.set(bitmap, shrink(source));
    }
    return bitmap;
  };
  window.VideoFrame = new Proxy(window.VideoFrame, {
    construct(target, args) {
      if (pixels.has(args[0])) {
        frames.set(args[1].timestamp, pixels.get(args[0]));
      }
      return new target(...args);
    },
  });
}

/** Runs in the page: replaces the captured frames with those of the finished
 * video. */
async function decodeFrames(width, height, fps) {
  const video = document.createElement("video");
  video.muted = true;
  video.src = URL.createObjectURL(window.finishedVideo);
  await new Promise((resolve, reject) => {
    video.onloadeddata = resolve;
    video.onerror = () => reject(new Error("The video does not play."));
  });
  const context = new OffscreenCanvas(width, height).getContext("2d", {
    willReadFrequently: true,
  });
  for (const [index, time] of [...window.capturedFrames.keys()]
    .sort((a, b) => a - b)
    .entries()) {
    video.currentTime = (index + 0.5) / fps;
    await new Promise((resolve) => {
      video.onseeked = resolve;
    });
    context.drawImage(video, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    const colors = new Uint8Array(width * height * 3);
    for (let from = 0, to = 0; from < data.length; from += 4, to += 3) {
      colors[to] = data[from];
      colors[to + 1] = data[from + 1];
      colors[to + 2] = data[from + 2];
    }
    window.capturedFrames.set(time, colors);
  }
}

async function render(name, scale, capture) {
  let deadline;
  const browser = await puppeteer.launch({
    headless: true,
    defaultViewport: { width: 1400, height: 900 },
    protocolTimeout: 600_000,
  });
  try {
    return await Promise.race([
      renderIn(browser, name, scale, capture),
      new Promise((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error(`${name} took over ${RUN_SECONDS} s`)),
          RUN_SECONDS * 1000,
        );
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    // Killed, because closing it waits forever when it hangs.
    browser.process().kill("SIGKILL");
  }
}

async function renderIn(browser, name, scale, capture) {
  const { server, port } = await startServer({
    root: `${ARTIFACTS}${name}/dist`,
    crossOriginIsolate: false,
  });
  try {
    const page = await browser.newPage();
    page.on("pageerror", (error) => console.error(name, error.message));
    page.on("dialog", (dialog) => {
      console.error(name, dialog.message());
      dialog.accept();
    });
    await page.evaluateOnNewDocument(captureFrames, scale, capture);
    await page.goto(`http://127.0.0.1:${port}/?${options.view}`);
    // Lets the first view finish, so that it doesn't compete for the workers.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const milliseconds = await page.evaluate(
      async (fields, kind, colors) => {
        const find = (selector) => document.querySelector(selector);
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        find("#animateZoom").click();
        await pause(300);
        find(`input[name=animateKind][value=${kind}]`).click();
        find(`input[name=animateColors][value=${colors}]`)?.click();
        for (const [id, value] of Object.entries(fields)) {
          find(id).value = value;
        }
        await pause(100);
        if (!find("#animateZoomForm").checkValidity()) {
          throw new Error("The dialog rejects these options.");
        }
        const start = performance.now();
        find("#animateZoomSubmit").click();
        let status = "";
        let changed = start;
        while (find("#animateZoomModal").open) {
          const label = find("#animateZoomSubmit").textContent;
          if (label !== status) {
            status = label;
            changed = performance.now();
          } else if (performance.now() - changed > 20_000) {
            throw new Error(`No progress for 20 s at "${status.trim()}"`);
          }
          await pause(10);
        }
        return performance.now() - start;
      },
      {
        "#animateWidth": width * scale,
        "#animateHeight": height * scale,
        "#animateDuration": options.duration,
        "#animateFps": options.fps,
      },
      options.kind,
      options.colors,
    );
    const frames = [];
    if (capture) {
      if (options.decoded && scale === 1) {
        await page.evaluate(decodeFrames, width, height, Number(options.fps));
      }
      const count = await page.evaluate(() => {
        window.sortedFrames = [...window.capturedFrames]
          .sort(([a], [b]) => a - b)
          .map(([, frame]) => frame);
        return window.sortedFrames.length;
      });
      for (let i = 0; i < count; i++) {
        const text = await page.evaluate((index) => {
          const bytes = window.sortedFrames[index];
          let binary = "";
          for (let at = 0; at < bytes.length; at += 32768) {
            binary += String.fromCharCode(...bytes.subarray(at, at + 32768));
          }
          return btoa(binary);
        }, i);
        frames.push(Buffer.from(text, "base64"));
      }
    }
    return { milliseconds, frames };
  } finally {
    server.close();
  }
}

function compare(frames, reference) {
  if (frames.length !== reference.length) {
    throw new Error(`${frames.length} frames against ${reference.length}`);
  }
  let error = 0;
  const flicker = [];
  let previous = null;
  frames.forEach((frame, index) => {
    const expected = reference[index];
    const difference = new Int16Array(frame.length);
    let sum = 0;
    let change = 0;
    for (let i = 0; i < difference.length; i++) {
      difference[i] = frame[i] - expected[i];
      sum += Math.abs(difference[i]);
      change += previous ? Math.abs(difference[i] - previous[i]) : 0;
    }
    error += sum / difference.length / frames.length;
    if (previous) {
      flicker.push(change / difference.length);
    }
    previous = difference;
  });
  return {
    error,
    flicker: flicker.reduce((a, b) => a + b, 0) / flicker.length,
    worst: Math.max(...flicker),
  };
}

const compareFrames = !options["time-only"];
const reference = compareFrames
  ? (await render(names[0], Number(options.reference), true)).frames
  : null;
const fastest = {};
for (let round = 0; round < Number(options.rounds); round++) {
  for (const name of names) {
    const { milliseconds, frames } = await render(name, 1, compareFrames);
    process.stderr.write(
      `${name} round ${round + 1}: ${(milliseconds / 1000).toFixed(1)} s\n`,
    );
    fastest[name] = Math.min(fastest[name] ?? Infinity, milliseconds);
    if (compareFrames && round === 0) {
      const { error, flicker, worst } = compare(frames, reference);
      console.log(
        `${name}: error ${error.toFixed(2)}, flicker ${flicker.toFixed(2)} (worst ${worst.toFixed(2)})`,
      );
    }
  }
}
for (const name of names) {
  console.log(`${name}: ${(fastest[name] / 1000).toFixed(1)} s`);
}
process.exit(0);
