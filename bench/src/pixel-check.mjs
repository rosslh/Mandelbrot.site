// Output check for a wasm build on the fixed corpus: does anything look
// different? Exits 1 if so.
//
//   node src/pixel-check.mjs --b <variant> [--a baseline] [--filter <s>]
//     [--exact]
//
// By default the candidate (--b) is judged against the fixed reference, and
// only differences that someone could see fail (output-check.mjs). --a is the
// build whose coloring code draws both pictures. --exact asks for
// byte-identical output between --a and --b instead, for a change that should
// not touch output at all.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathwayFor } from "./normalize.mjs";
import { checkOutput } from "./output-check.mjs";

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE =
  "Usage: node src/pixel-check.mjs --b <variant> [--a baseline] [--filter <s>] [--exact]";

function parseArgs(argv) {
  const opts = { a: "baseline", b: null, filter: null, exact: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--a") opts.a = argv[++i];
    else if (arg === "--b") opts.b = argv[++i];
    else if (arg === "--filter") opts.filter = argv[++i];
    else if (arg === "--exact") opts.exact = true;
    else throw new Error(`Unexpected argument: ${arg}\n${USAGE}`);
  }
  if (!opts.a || !opts.b) throw new Error(USAGE);
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const corpus = JSON.parse(
    readFileSync(join(benchDir, "corpus", "corpus.json"), "utf8"),
  );
  const cases = corpus.cases.filter(
    ({ id, zoom }) =>
      !opts.filter ||
      id.includes(opts.filter) ||
      pathwayFor(zoom).includes(opts.filter),
  );
  const failing = await checkOutput({
    baseline: opts.a,
    candidate: opts.b,
    cases,
    defaults: corpus.defaults,
    exact: opts.exact,
  });
  if (failing.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
