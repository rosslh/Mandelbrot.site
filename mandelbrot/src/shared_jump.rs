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
//! Powers above `DEGREE` are dropped. A running estimate of what that leaves
//! out, which errs on the high side, stops the block before the error amounts
//! to moving a pixel by more than a small fraction of its own width. The block then splits into four, whose smaller
//! size makes their polynomials accurate for longer, until blocks are so small
//! that it is cheaper to iterate their pixels. Each pixel starts from its
//! block's polynomial, with the iterations so far already counted.

use num::complex::Complex64;

/// Highest power of the offset that is kept.
const DEGREE: usize = 12;
/// Blocks are not split further once both sides are at most this many pixels.
/// Smaller blocks cost about as much to iterate as their pixels do, and more
/// inside the set, where most pixels are filled in without being iterated.
const MIN_BLOCK: usize = 32;
/// The dropped terms may move a pixel by this share of its width, and by as
/// much again after each split. 2^-10 made a visible difference to one view
/// with a budget of a million iterations (bench/LOG.md, 2027-01-02).
const MAX_SHIFT: f64 = 1.0 / 65536.0;
/// Coefficients smaller than this are zeroed, which keeps every product out of
/// the subnormal range, where some processors are many times slower. They are
/// too small to matter: no block is narrower than about 2^-249.
const SMALLEST: f64 = 1e-150;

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

    /// Distance from the center to a corner pixel, in pixels.
    fn radius(&self) -> f64 {
        ((self.width - 1) as f64 / 2.0).hypot((self.height - 1) as f64 / 2.0)
    }

    fn is_leaf(&self) -> bool {
        self.width.max(self.height) <= MIN_BLOCK
    }

    /// Four quarters, or two halves of an area much longer than it is wide.
    fn parts(&self) -> Vec<Area> {
        let halves = |start: usize, length: usize, other: usize| {
            if 2 * length > other {
                let middle = start + length / 2;
                vec![(start, length / 2), (middle, length - length / 2)]
            } else {
                vec![(start, length)]
            }
        };
        let rows = halves(self.row, self.height, self.width);
        halves(self.column, self.width, self.height)
            .into_iter()
            .flat_map(|(column, width)| {
                rows.iter().map(move |&(row, height)| Area {
                    column,
                    row,
                    width,
                    height,
                })
            })
            .collect()
    }
}

#[derive(Clone, Copy)]
struct Polynomial {
    /// Coefficients of `u^1 ..= u^DEGREE`.
    re: [f64; DEGREE],
    im: [f64; DEGREE],
}

struct Block {
    area: Area,
    /// The center's offset from the reference point, and the distance from it
    /// to a corner pixel, where `|u|` is 1.
    dc: Complex64,
    radius: f64,
    /// The center's own perturbation state, rebased like any pixel's.
    dz: Complex64,
    z: Complex64,
    index: usize,
    iterations: u32,
    polynomial: Polynomial,
    /// Estimate of the dropped terms' total anywhere in the block.
    dropped: f64,
    level: u32,
}

/// One iteration of a polynomial.
struct Step {
    polynomial: Polynomial,
    /// Bound on the terms this step dropped.
    dropped: f64,
    /// How far from the center's value the block's values lie, at most: before
    /// the step, and after it.
    old_reach: f64,
    reach: f64,
    /// How fast the values change with `u` where they change the least, at
    /// least. Not above 0 if two places in the block may share a value.
    slope: f64,
}

/// The polynomial of `(z + p)^2 - z^2 + radius * u`.
///
/// Kept out of line so that V8 can swap in the optimized version between two
/// calls: a block's whole run is a single call to `Block::run`.
#[inline(never)]
fn next_polynomial(p: &Polynomial, z: Complex64, radius: f64) -> Step {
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
    re[0] += radius;
    for part in [&mut re, &mut im] {
        for value in part.iter_mut() {
            *value = if value.abs() < SMALLEST { 0.0 } else { *value };
        }
    }

    let mut sizes = [0.0; DEGREE];
    for k in 0..DEGREE {
        sizes[k] = p.re[k].abs() + p.im[k].abs();
    }
    let mut dropped = 0.0;
    let mut old_reach = 0.0;
    for i in 0..DEGREE {
        old_reach += sizes[DEGREE - 1 - i];
        dropped += sizes[i] * old_reach;
    }
    let first = length(Complex64::new(re[0], im[0]));
    let mut reach = first;
    let mut slope = first;
    for k in 1..DEGREE {
        let size = re[k].abs() + im[k].abs();
        reach += size;
        slope -= (k + 1) as f64 * size;
    }
    Step {
        polynomial: Polynomial { re, im },
        dropped,
        old_reach,
        reach,
        slope,
    }
}

/// `norm_sqr` is exact enough here, and unlike `norm` needs no libm call.
fn length(z: Complex64) -> f64 {
    z.norm_sqr().sqrt()
}

impl Block {
    /// Iterates until the polynomial would stop being accurate, a pixel might
    /// escape, or the budget is spent.
    fn run(&mut self, orbit: &[(f64, f64)], max_iterations: u32, escape_radius: f64) {
        let last_index = orbit.len() - 1;
        // `slope / area.radius()` is how far apart the closest neighbors are.
        // Comparing the error with the block's whole reach instead is not
        // enough: near a minibrot's center, neighbors' values all but coincide,
        // and an error that is small for the block can erase the minibrot.
        let allowed = MAX_SHIFT * f64::from(self.level + 1) / self.area.radius();
        while self.iterations < max_iterations {
            let next = next_polynomial(&self.polynomial, self.z, self.radius);
            // The error grows like any small offset does: by 2z, which differs
            // from the center's wherever the block has spread out.
            let dropped = 2.0 * (length(self.z) + next.old_reach) * self.dropped + next.dropped;

            let (ref_re, ref_im) = orbit[self.index];
            let mut dz = (Complex64::new(2.0 * ref_re, 2.0 * ref_im) + self.dz) * self.dz + self.dc;
            let mut index = self.index + 1;
            let z = Complex64::new(orbit[index].0 + dz.re, orbit[index].1 + dz.im);
            if dropped > allowed * next.slope || length(z) + next.reach >= escape_radius {
                return;
            }
            if index == last_index || z.norm_sqr() < dz.norm_sqr() {
                dz = z;
                index = 0;
            }
            self.polynomial = next.polynomial;
            self.dropped = dropped;
            self.dz = dz;
            self.z = z;
            self.index = index;
            self.iterations += 1;
        }
    }

    /// The state at offset `dz` from the reference orbit, rebased if needed.
    fn rebased(&self, orbit: &[(f64, f64)], dz: Complex64) -> (Complex64, Complex64, usize) {
        let (ref_re, ref_im) = orbit[self.index];
        let z = Complex64::new(ref_re + dz.re, ref_im + dz.im);
        if z.norm_sqr() < dz.norm_sqr() {
            (z, z, 0)
        } else {
            (dz, z, self.index)
        }
    }

    /// The same values, as a polynomial around the center of a part.
    fn part(&self, orbit: &[(f64, f64)], area: Area, dc: Complex64, radius: f64) -> Block {
        let shift = (dc - self.dc) / self.radius;
        let ratio = radius / self.radius;

        // Taylor shift by repeated synthetic division.
        let mut c = [Complex64::new(0.0, 0.0); DEGREE + 1];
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

        let (dz, z, index) = self.rebased(orbit, self.dz + c[0]);
        Block {
            area,
            dc,
            radius,
            dz,
            z,
            index,
            iterations: self.iterations,
            polynomial,
            dropped: self.dropped,
            level: self.level + 1,
        }
    }

    /// Where the pixel at offset `dc` from the reference point starts.
    fn pixel_start(&self, orbit: &[(f64, f64)], dc: Complex64) -> PixelStart {
        let u = (dc - self.dc) / self.radius;
        let mut sum = Complex64::new(0.0, 0.0);
        for k in (0..DEGREE).rev() {
            sum = (sum + Complex64::new(self.polynomial.re[k], self.polynomial.im[k])) * u;
        }
        let (dz, _, index) = self.rebased(orbit, self.dz + sum);
        PixelStart {
            dz,
            index,
            iterations: self.iterations,
        }
    }
}

/// An image's blocks, each iterated as far as it goes.
pub struct SharedJumps {
    blocks: Vec<Block>,
    /// Each pixel's block, in row-major order.
    block_of: Vec<u32>,
}

impl SharedJumps {
    /// `dc_at` gives the offset from the reference point at fractional pixel
    /// positions. `None` for an image a single pixel wide or high, or one that
    /// covers no area.
    pub fn new(
        orbit: &[(f64, f64)],
        dc_at: impl Fn(f64, f64) -> Complex64,
        width: usize,
        height: usize,
        max_iterations: u32,
        escape_radius: f64,
    ) -> Option<SharedJumps> {
        if width.min(height) < 2 {
            return None;
        }
        // An area's center and its distance to a corner pixel.
        let place = |area: &Area| {
            let (column, row) = area.center();
            let center = dc_at(column, row);
            let corner = dc_at(area.column as f64, area.row as f64);
            (center, length(corner - center))
        };

        let area = Area {
            column: 0,
            row: 0,
            width,
            height,
        };
        let (dc, radius) = place(&area);
        if !radius.is_normal() {
            return None;
        }
        let mut polynomial = Polynomial {
            re: [0.0; DEGREE],
            im: [0.0; DEGREE],
        };
        polynomial.re[0] = radius;
        // z_1 = c, counted as iteration 0 like the per-pixel loops do.
        let z = Complex64::new(orbit[1].0 + dc.re, orbit[1].1 + dc.im);
        let rebase = orbit.len() == 2 || z.norm_sqr() < dc.norm_sqr();
        let mut pending = vec![Block {
            area,
            dc,
            radius,
            dz: if rebase { z } else { dc },
            z,
            index: if rebase { 0 } else { 1 },
            iterations: 0,
            polynomial,
            dropped: 0.0,
            level: 0,
        }];

        let mut blocks = Vec::new();
        let mut block_of = vec![0; width * height];
        while let Some(mut block) = pending.pop() {
            block.run(orbit, max_iterations, escape_radius);
            let area = block.area;
            if block.iterations < max_iterations && !area.is_leaf() {
                for part in area.parts() {
                    let (dc, radius) = place(&part);
                    pending.push(block.part(orbit, part, dc, radius));
                }
                continue;
            }
            for row in area.row..area.row + area.height {
                let start = row * width + area.column;
                block_of[start..start + area.width].fill(blocks.len() as u32);
            }
            blocks.push(block);
        }
        Some(SharedJumps { blocks, block_of })
    }

    /// Where a pixel's own iteration starts. `dc` is its offset from the
    /// reference point.
    pub fn pixel_start(&self, orbit: &[(f64, f64)], pixel: usize, dc: Complex64) -> PixelStart {
        self.blocks[self.block_of[pixel] as usize].pixel_start(orbit, dc)
    }
}
