// Command-line options for the bench scripts. Not node:util's parseArgs, which
// refuses values that start with a dash, like --rustflags "-C ...".

import { resolve } from "node:path";

// How to read an option's value, besides Number, String and Boolean (a flag,
// which takes none).
export const path = (value) => resolve(value);
export const list = (value) => value.split(",");
export const viewport = (value) => {
  const [width, height] = value.split("x").map(Number);
  return { width, height };
};

/** Parses options given as { name: [how to read it, default] }, where
 * `budgetMs` is --budget-ms. Options without a default start as null. One
 * argument without a name is allowed if `positional` says what to call it.
 * Anything else throws, as do missing `required` options, showing `usage`. */
export function parseArgs(spec, { positional, required = [], usage = "" } = {}) {
  const argv = process.argv.slice(2);
  const opts = Object.fromEntries(
    Object.entries(spec).map(([name, [, fallback = null]]) => [name, fallback]),
  );
  if (positional) opts[positional] = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const name = arg.replace(/^--/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase());
    if (arg.startsWith("--") && Object.hasOwn(spec, name)) {
      const [read] = spec[name];
      if (read !== Boolean && i + 1 === argv.length) throw new Error(`${arg} needs a value`);
      opts[name] = read === Boolean || read(argv[++i]);
    } else if (!arg.startsWith("--") && positional && opts[positional] === null) {
      opts[positional] = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}\n${usage}`);
    }
  }
  if (required.some((name) => !opts[name])) throw new Error(usage);
  return opts;
}
