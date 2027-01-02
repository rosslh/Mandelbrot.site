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
import { parseArgs } from "./args.mjs";
import { pathwayFor } from "./normalize.mjs";
import { checkOutput } from "./output-check.mjs";

const benchDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function main() {
  const opts = parseArgs(
    {
      a: [String, "baseline"],
      b: [String],
      filter: [String],
      exact: [Boolean, false],
    },
    {
      required: ["a", "b"],
      usage:
        "Usage: node src/pixel-check.mjs --b <variant> [--a baseline] [--filter <s>] [--exact]",
    },
  );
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
