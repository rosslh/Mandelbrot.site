// Coordinates are kept as decimal strings, since deep views need more digits
// than an ordinary number holds. All arithmetic on them is in Rust
// (mandelbrot/src/coordinates.rs).

// The plain and scientific notations that the Rust parser understands.
const DECIMAL_PATTERN = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/;

export function isValidDecimalCoordinate(value: string): boolean {
  return DECIMAL_PATTERN.test(value.trim());
}
