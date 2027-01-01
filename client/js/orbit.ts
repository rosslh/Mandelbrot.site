// The orbit of a point: the values z takes as z -> z^power + c iterates from
// z = 0. Computed in mandelbrot/src/orbit.rs.

import { maths, type RustMaths } from "./maths";

export type Orbit = {
  // 0, then the value after each step.
  points: { re: number; im: number }[];
  // Why the orbit ends at its last point:
  // - "escaped": that step left the escape radius.
  // - "repeats": it retraces a cycle exactly from there, so never escapes.
  // - "stopped": it goes on, but the step limit was reached or the next
  //   step could not be trusted.
  end: "escaped" | "repeats" | "stopped";
};

// The order of OrbitEnd in Rust.
const ORBIT_ENDS = ["escaped", "repeats", "stopped"] as const;

/** The orbit of the point at a tile position, for up to `maxSteps` steps, each
 * within `tolerance` of its exact value. */
export function orbitAtPoint(
  options: Parameters<RustMaths["orbit_at_point"]>[0],
): Orbit {
  const orbit = maths().orbit_at_point(options);
  const coordinates = orbit.points();
  const end = ORBIT_ENDS[orbit.end];
  orbit.free();

  const points = [];
  for (let i = 0; i < coordinates.length; i += 2) {
    points.push({ re: coordinates[i], im: coordinates[i + 1] });
  }
  return { points, end };
}
