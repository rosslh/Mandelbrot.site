//! Iterating a whole block of pixels at once (quadratic set, f64 deltas).
//!
//! Neighboring pixels of a deep view follow almost the same orbit for most of
//! their iterations. While they do, the pixels' values are a smooth function
//! of their position in the block, so a short polynomial in that position
//! stands in for all of them: `z_n(u) = z_n(center) + sum b_k u^k`, where `u`
//! is the offset from the block's center, scaled so the block fits the unit
//! disc. Squaring and adding `c` maps the polynomial to the next iteration's,
//! so one step for the block replaces one step for each of its pixels.
//!
//! Powers above `DEGREE` are dropped. A running bound on what that leaves out
//! stops the block before the error could move any pixel by more than a small
//! fraction of its own width. The block then splits into four, whose smaller
//! size makes their polynomials accurate for longer, until blocks are so small
//! that it is cheaper to iterate their pixels. Each pixel starts from its
//! block's polynomial, with the iterations so far already counted.

use num::complex::Complex64;

/// Highest power of the offset that is kept.
const DEGREE: usize = 16;
/// Blocks this wide or narrower are not split further.
const MIN_BLOCK: usize = 16;
/// The dropped terms may move a pixel by this share of its width, and by as
/// much again after each split. 2^-10 made a visible difference to one view
/// with a budget of a million iterations (bench/LOG.md, 2027-01-02).
const MAX_SHIFT: f64 = 1.0 / 65536.0;

/// Where a pixel's own iteration starts.
#[derive(Clone, Copy)]
pub struct PixelStart {
    pub dz: Complex64,
    pub index: usize,
    pub iterations: u32,
}

/// The rectangle a block covers, in pixels.
#[derive(Clone, Copy)]
struct Area {
    column: usize,
    row: usize,
    width: usize,
    height: usize,
}

impl Area {
    fn center(&self) -> (f64, f64) {
        (
            self.column as f64 + (self.width - 1) as f64 / 2.0,
            self.row as f64 + (self.height - 1) as f64 / 2.0,
        )
    }

    /// Distance from the center to a corner pixel.
    fn radius(&self) -> f64 {
        ((self.width - 1) as f64 / 2.0).hypot((self.height - 1) as f64 / 2.0)
    }
}

#[derive(Clone, Copy)]
struct Polynomial {
    /// Coefficients of `u^1 ..= u^DEGREE`.
    re: [f64; DEGREE],
    im: [f64; DEGREE],
}

#[derive(Clone)]
struct Block {
    area: Area,
    dc: Complex64,
    dz: Complex64,
    z: Complex64,
    index: usize,
    iterations: u32,
    polynomial: Polynomial,
    /// Bound on the dropped terms anywhere in the block.
    dropped: f64,
    level: u32,
}

fn length(re: f64, im: f64) -> f64 {
    (re * re + im * im).sqrt()
}

/// The polynomial of `(z + p)^2 - z^2 + radius * u`, with the sizes of the
/// terms it drops and of the result.
///
/// Kept out of line so that V8 can swap in the optimized version between two
/// calls: a block's whole run is a single call to `Block::run`.
#[inline(never)]
fn next_polynomial(p: &Polynomial, z: Complex64, dc_step: Complex64) -> (Polynomial, f64, f64) {
    let (two_re, two_im) = (2.0 * z.re, 2.0 * z.im);
    let mut re = [0.0; DEGREE];
    let mut im = [0.0; DEGREE];
    for k in 0..DEGREE {
        re[k] = two_re * p.re[k] - two_im * p.im[k];
        im[k] = two_re * p.im[k] + two_im * p.re[k];
    }
    // u^(i+1) * u^(j+1) = u^(i+j+2), stored at i+j+1.
    for i in 0..DEGREE - 1 {
        let (a_re, a_im) = (p.re[i], p.im[i]);
        let count = DEGREE - 1 - i;
        let (out_re, out_im) = (&mut re[i + 1..], &mut im[i + 1..]);
        let (in_re, in_im) = (&p.re[..count], &p.im[..count]);
        for (((out_re, out_im), &b_re), &b_im) in
            out_re.iter_mut().zip(out_im).zip(in_re).zip(in_im)
        {
            *out_re += a_re * b_re - a_im * b_im;
            *out_im += a_re * b_im + a_im * b_re;
        }
    }
    re[0] += dc_step.re;
    im[0] += dc_step.im;

    let mut sizes = [0.0; DEGREE];
    for k in 0..DEGREE {
        sizes[k] = p.re[k].abs() + p.im[k].abs();
    }
    let mut dropped = 0.0;
    let mut tail = 0.0;
    for i in 0..DEGREE {
        tail += sizes[DEGREE - 1 - i];
        dropped += sizes[i] * tail;
    }
    let mut reach = 0.0;
    for k in 0..DEGREE {
        reach += re[k].abs() + im[k].abs();
    }
    (Polynomial { re, im }, dropped, reach)
}

impl Block {
    fn evaluate(&self, u: Complex64) -> Complex64 {
        let p = &self.polynomial;
        let mut sum = Complex64::new(0.0, 0.0);
        for k in (0..DEGREE).rev() {
            sum = (sum + Complex64::new(p.re[k], p.im[k])) * u;
        }
        sum
    }

    /// Iterates until the polynomial would stop being accurate, a pixel might
    /// escape, or the budget is spent.
    fn run(&mut self, orbit: &[(f64, f64)], dc_step: Complex64, max_iterations: u32, radius: f64) {
        let last_index = orbit.len() - 1;
        let radius_px = self.area.radius();
        let allowed = MAX_SHIFT * f64::from(self.level + 1) / radius_px;
        while self.iterations < max_iterations {
            let (next, new_dropped, reach) = next_polynomial(&self.polynomial, self.z, dc_step);
            let dropped = 2.0 * length(self.z.re, self.z.im) * self.dropped + new_dropped;

            let (ref_re, ref_im) = orbit[self.index];
            let mut dz = (Complex64::new(2.0 * ref_re, 2.0 * ref_im) + self.dz) * self.dz + self.dc;
            let mut index = self.index + 1;
            let z = Complex64::new(orbit[index].0 + dz.re, orbit[index].1 + dz.im);
            // `reach / radius_px` is about how far apart neighboring pixels are.
            if dropped > allowed * reach || length(z.re, z.im) + reach >= radius {
                return;
            }
            if index == last_index || z.norm_sqr() < dz.norm_sqr() {
                dz = z;
                index = 0;
            }
            self.polynomial = next;
            self.dropped = dropped;
            self.dz = dz;
            self.z = z;
            self.index = index;
            self.iterations += 1;
        }
    }

    /// The same values, as a polynomial around the center of a part.
    fn part(&self, orbit: &[(f64, f64)], area: Area, dc: Complex64) -> Block {
        let (column, row) = self.area.center();
        let (part_column, part_row) = area.center();
        let scale = 1.0 / self.area.radius();
        // Rows go down the image, and so against the imaginary axis.
        let shift = Complex64::new((part_column - column) * scale, (row - part_row) * scale);
        let ratio = area.radius() * scale;

        // Taylor shift by repeated synthetic division.
        let mut c: [Complex64; DEGREE + 1] = [Complex64::new(0.0, 0.0); DEGREE + 1];
        for k in 0..DEGREE {
            c[k + 1] = Complex64::new(self.polynomial.re[k], self.polynomial.im[k]);
        }
        for i in 0..DEGREE {
            for k in (i..DEGREE).rev() {
                let above = c[k + 1];
                c[k] += above * shift;
            }
        }
        let mut polynomial = self.polynomial;
        let mut power = 1.0;
        for k in 0..DEGREE {
            power *= ratio;
            polynomial.re[k] = c[k + 1].re * power;
            polynomial.im[k] = c[k + 1].im * power;
        }

        let mut dz = self.dz + c[0];
        let mut index = self.index;
        let z = Complex64::new(orbit[index].0 + dz.re, orbit[index].1 + dz.im);
        if z.norm_sqr() < dz.norm_sqr() {
            dz = z;
            index = 0;
        }
        Block {
            area,
            dc,
            dz,
            z,
            index,
            iterations: self.iterations,
            polynomial,
            dropped: self.dropped,
            level: self.level + 1,
        }
    }
}

/// Every pixel's starting point, in row-major order. `dc_at` gives the offset
/// from the reference point at fractional pixel positions; `step` is the pixel
/// spacing, which must be the same both ways.
pub fn pixel_starts(
    orbit: &[(f64, f64)],
    dc_at: impl Fn(f64, f64) -> Complex64,
    image_width: usize,
    image_height: usize,
    max_iterations: u32,
    escape_radius: f64,
) -> Vec<PixelStart> {
    let blank = PixelStart {
        dz: Complex64::new(0.0, 0.0),
        index: 0,
        iterations: 0,
    };
    let mut starts = vec![blank; image_width * image_height];
    let spacing = (dc_at(1.0, 0.0) - dc_at(0.0, 0.0)).re;

    let area = Area {
        column: 0,
        row: 0,
        width: image_width,
        height: image_height,
    };
    let (column, row) = area.center();
    let dc = dc_at(column, row);
    let mut polynomial = Polynomial {
        re: [0.0; DEGREE],
        im: [0.0; DEGREE],
    };
    polynomial.re[0] = spacing * area.radius();
    // z_1 = c, counted as iteration 0 like the per-pixel loops do.
    let z = Complex64::new(orbit[1].0 + dc.re, orbit[1].1 + dc.im);
    let rebase = orbit.len() == 2 || z.norm_sqr() < dc.norm_sqr();
    let mut blocks = vec![Block {
        area,
        dc,
        dz: if rebase { z } else { dc },
        z,
        index: if rebase { 0 } else { 1 },
        iterations: 0,
        polynomial,
        dropped: 0.0,
        level: 0,
    }];

    while let Some(mut block) = blocks.pop() {
        let radius = block.area.radius();
        block.run(
            orbit,
            Complex64::new(spacing * radius, 0.0),
            max_iterations,
            escape_radius,
        );
        let Area {
            column,
            row,
            width,
            height,
        } = block.area;

        if block.iterations < max_iterations && width.min(height) > MIN_BLOCK {
            let (left, top) = (width / 2, height / 2);
            for (x, w) in [(column, left), (column + left, width - left)] {
                for (y, h) in [(row, top), (row + top, height - top)] {
                    let area = Area {
                        column: x,
                        row: y,
                        width: w,
                        height: h,
                    };
                    let (center_column, center_row) = area.center();
                    blocks.push(block.part(orbit, area, dc_at(center_column, center_row)));
                }
            }
            continue;
        }

        let (center_column, center_row) = block.area.center();
        let (ref_re, ref_im) = orbit[block.index];
        for y in row..row + height {
            for x in column..column + width {
                let u = Complex64::new(
                    (x as f64 - center_column) / radius,
                    (center_row - y as f64) / radius,
                );
                let mut dz = block.dz + block.evaluate(u);
                let mut index = block.index;
                let z = Complex64::new(ref_re + dz.re, ref_im + dz.im);
                if z.norm_sqr() < dz.norm_sqr() {
                    dz = z;
                    index = 0;
                }
                starts[y * image_width + x] = PixelStart {
                    dz,
                    index,
                    iterations: block.iterations,
                };
            }
        }
    }
    starts
}
