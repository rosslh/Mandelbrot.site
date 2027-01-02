// Shared Chrome session setup for run.mjs and pixel-check.mjs: starts the
// static server, launches pinned Chrome for Testing, and loads one wasm
// module instance per variant into the bench page.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import { startServer } from "./server.mjs";

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function readVariantMeta(name) {
  const metaPath = join(benchDir, "artifacts", name, "meta.json");
  try {
    return JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    throw new Error(
      `Variant "${name}" not built (missing ${metaPath}); run: node src/build.mjs ${name} [flags]`,
    );
  }
}

// Fails DNS for everything except localhost: no telemetry, no external fetches
// (ipapi.co, github buttons), no network noise. Page-level request interception
// can't do this — it never sees requests made inside dedicated workers and
// stalls them instead.
export const OFFLINE = "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1";

export function launchBrowser(flags) {
  return puppeteer.launch({
    args: [
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      ...(process.env.CI ? ["--no-sandbox"] : []),
      ...flags,
    ],
  });
}

export async function startSession(variantNames) {
  const { server, port } = await startServer();
  const browser = await launchBrowser(["--js-flags=--expose-gc"]);
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error("[page error]", error));
  page.on("console", (message) => {
    if (message.type() === "error") console.error("[page]", message.text());
  });

  await page.goto(`http://127.0.0.1:${port}/bench/page/index.html`);
  await page.evaluate(() => window.benchReady);
  const loaded = await page.evaluate(
    (urls) => window.loadVariants(urls),
    variantNames.map((name) => `/bench/artifacts/${name}/pkg/mandelbrot.js`),
  );
  if (!loaded.crossOriginIsolated) {
    console.warn("Warning: page is not crossOriginIsolated; timer resolution is 100us");
  }

  return {
    page,
    browser,
    chromeVersion: await browser.version(),
    close: async () => {
      await browser.close();
      server.close();
    },
  };
}
