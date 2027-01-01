// The site's Rust maths (CONTRIBUTING.md, "Where Maths Lives") for the harness:
// built from the working tree, whatever variants are being compared. The
// client's GPU renderer needs it in the page, and the palette fit in node.

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const crateDir = join(repoDir, "mandelbrot");
const pkgDir = join(repoDir, "bench", "artifacts", "maths", "pkg");
const wasmPath = join(pkgDir, "mandelbrot_bg.wasm");

const modified = (path) =>
  statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** Where the page finds it, on the harness's server. */
export const MATHS_URL = "/bench/artifacts/maths/pkg/mandelbrot.js";

/** Builds the module if the crate has changed since the last time. */
export function buildMaths() {
  const sources = readdirSync(join(crateDir, "src"), { recursive: true }).map(
    (file) => join(crateDir, "src", file),
  );
  const newest = Math.max(
    ...[...sources, join(crateDir, "Cargo.toml")].map(modified),
  );
  if (modified(wasmPath) > newest) return;
  const { status, stderr } = spawnSync(
    "wasm-pack",
    ["build", "--release", "--target", "web", "--out-dir", pkgDir],
    { cwd: crateDir, encoding: "utf8" },
  );
  if (status !== 0) throw new Error(`Building the maths failed:\n${stderr}`);
}

/** The module, loaded in node. */
export async function loadMaths() {
  buildMaths();
  const maths = await import(join(pkgDir, "mandelbrot.js"));
  maths.initSync({ module: readFileSync(wasmPath) });
  return maths;
}

/** Loads the module in a page as `window.maths`. */
export async function loadMathsInPage(page) {
  buildMaths();
  await page.evaluate(async (url) => {
    const maths = await import(url);
    await maths.default();
    window.maths = maths;
  }, MATHS_URL);
}
