//! Locating the exact center (nucleus) of the minibrot around a point.
//!
//! Every hyperbolic component of the set — the main cardioid, each bulb, each
//! minibrot's cardioid — has a single *nucleus*: the parameter `c` whose
//! critical orbit is periodic, `z_p(c) = 0` for the component's period `p`.
//! It is the natural "center" of a minibrot (the point its cusp, bulbs and
//! antenna are arranged around), so centering a view on it is exact at any
//! zoom depth.
//!
//! Finding one from a clicked point takes three steps:
//!
//! 1. *Period candidates.* Iterating the clicked point's orbit and recording
//!    each index where `|z_n|` reaches a new minimum (the partial periods, the
//!    same quantity the atom-domain coloring shows) yields the periods of the
//!    components whose atom domains contain the point, smallest first. The
//!    last record is the atom domain the click landed in.
//! 2. *Newton's method* on `z_p(c) = 0`, run in arbitrary precision for the
//!    position and with an extended-exponent derivative (which overflows f64
//!    at depth), from the clicked point. Candidates are tried from the last
//!    record backwards until one converges to a nucleus on screen. For a
//!    click inside a component, the last record can be a multiple `kp` of the
//!    period (the orbit settling onto its cycle keeps setting records), so
//!    the converged nucleus's true period is the smallest divisor at which
//!    its orbit already returns to zero.
//! 3. *Climbing from bulbs to their minibrot* (exponent 2 only). Clicking a
//!    minibrot's bulb converges to that bulb's own nucleus; the shape
//!    estimate tells disk-like satellite bulbs from cardioids, and a satellite
//!    is replaced by its parent component (a period dividing its own whose
//!    nucleus sits within the parent's size) until a cardioid is reached, as
//!    long as the parent's nucleus is still on screen.

use dashu::base::{BitTest, UnsignedAbs};
use dashu::integer::IBig;

use crate::float_exp::{exp_value_less_than, ComplexExp};
use crate::perturbation::{parse_decimal, tile_coordinate_offset, BigFloat};

#[cfg(test)]
#[path = "nucleus_test.rs"]
mod nucleus_test;

type BigComplex = (BigFloat, BigFloat);

/// Orbits whose squared magnitude exceeds this are treated as escaped. Larger
/// than the renderer's escape radius so a Newton iterate slightly outside the
/// set (whose orbit still tracks the nucleus's for the whole period) is not
/// rejected.
const NEWTON_ESCAPE_NORM_SQR: f64 = 1e10;

/// Escape radius (squared) for the candidate search; matches the renderer's
/// `ESCAPE_RADIUS` of 3 so records stop where the visible orbit escapes.
const CANDIDATE_ESCAPE_NORM_SQR: f64 = 9.0;

/// Newton converges quadratically once close; this only bounds the number of
/// steps spent in its initial, slower approach from the clicked point.
const MAX_NEWTON_STEPS: u32 = 64;

/// How many period candidates (largest record first) to run Newton on before
/// giving up. Each attempt costs a few orbit passes of its period.
const MAX_CANDIDATE_ATTEMPTS: usize = 5;

/// Bounds the satellite-to-parent climb (each level at least halves the
/// period, so this is far more than any realistic nesting).
const MAX_CLIMB_DEPTH: u32 = 16;

/// Converged positions are refined to this many bits below the pixel size:
/// far beyond what a view at this depth can show, so zooming straight in on
/// the result stays centered for dozens of levels (the client keeps the
/// matching number of digits).
const TOLERANCE_BITS_BELOW_PIXEL: i64 = 64;

/// Working precision beyond the pixel size. The orbit's rounding error is
/// amplified by the derivative, which near a nucleus is about the inverse of
/// the component's size; this headroom keeps Newton's residual well below
/// the convergence tolerance for minibrots far smaller than a pixel.
const PRECISION_BITS_BELOW_PIXEL: i64 = 96;

/// A located nucleus.
#[derive(Debug, Clone)]
pub struct Nucleus {
    pub re: BigFloat,
    pub im: BigFloat,
    pub period: u32,
}

/// Inputs for a nucleus search around `c`. Distances are given as base-2
/// logarithms so they stay representable at any depth.
pub struct NucleusSearch {
    pub c_re: BigFloat,
    pub c_im: BigFloat,
    /// Highest period considered (the view's iteration cap).
    pub max_iterations: u32,
    pub exponent: u32,
    /// A nucleus farther than this from `c` (the viewport's half-diagonal)
    /// is not accepted: the view must not jump off screen.
    pub max_distance_log2: f64,
    /// Complex-plane size of one screen pixel.
    pub pixel_spacing_log2: f64,
}

/// Working precision for a view with the given pixel size.
pub fn precision_bits_for_pixel(pixel_spacing_log2: f64) -> usize {
    let below_unit = (-pixel_spacing_log2).ceil().max(0.0) as i64;
    (below_unit + PRECISION_BITS_BELOW_PIXEL).max(128) as usize
}

/// The point at a fractional Leaflet tile coordinate, in arbitrary precision:
/// `origin + offset(tile) * 2^-zoom_offset`, exactly as the tile renderer
/// places its pixels.
pub fn point_at_tile_coordinate(
    origin_re: &str,
    origin_im: &str,
    tile_x: f64,
    tile_y: f64,
    tile_zoom: i32,
    zoom_offset: u32,
    precision_bits: usize,
) -> Result<BigComplex, String> {
    let origin_re = parse_decimal(origin_re, precision_bits)?;
    let origin_im = parse_decimal(origin_im, precision_bits)?;
    let scaled = |offset: f64| -> BigFloat {
        let (mantissa, exponent) = f64_parts(offset);
        BigFloat::from_parts(
            IBig::from(mantissa),
            (exponent - zoom_offset as i64) as isize,
        )
    };
    Ok((
        origin_re + scaled(tile_coordinate_offset(tile_x, tile_zoom)),
        origin_im - scaled(tile_coordinate_offset(tile_y, tile_zoom)),
    ))
}

/// Finds the nucleus of the minibrot around the search point, or `None` when
/// no nucleus within `max_distance` could be located.
pub fn find_nucleus(search: &NucleusSearch) -> Option<Nucleus> {
    let precision = precision_bits_for_pixel(search.pixel_spacing_log2);
    let c0: BigComplex = (
        search.c_re.clone().with_precision(precision).value(),
        search.c_im.clone().with_precision(precision).value(),
    );
    let tolerance_log2 = search.pixel_spacing_log2 - TOLERANCE_BITS_BELOW_PIXEL as f64;
    let exponent = search.exponent.max(2);

    let candidates = record_minima(&c0, search.max_iterations, exponent);
    let max_distance_log2 = search.max_distance_log2;
    let mut found: Option<Nucleus> = None;
    for &candidate in candidates.iter().rev().take(MAX_CANDIDATE_ATTEMPTS) {
        let Some(nucleus) = newton_nucleus(&c0, candidate, exponent, tolerance_log2, precision)
        else {
            continue;
        };
        if distance_log2(&nucleus, &c0) > max_distance_log2 {
            continue;
        }
        let period = reduce_period(&nucleus, candidate, exponent, tolerance_log2);
        found = Some(Nucleus {
            re: nucleus.0,
            im: nucleus.1,
            period,
        });
        break;
    }

    let mut nucleus = found?;
    if exponent == 2 {
        for _ in 0..MAX_CLIMB_DEPTH {
            match parent_cardioid_step(&nucleus, &c0, max_distance_log2, tolerance_log2, precision)
            {
                Some(parent) => nucleus = parent,
                None => break,
            }
        }
    }
    Some(nucleus)
}

/// Where to center the view on a found minibrot: the point that sits within
/// it as the default view's center, `-0.5`, sits within the whole set (whose
/// main cardioid has its nucleus at 0 and size 1). A minibrot is close to a
/// copy of the whole set scaled and rotated by its complex size estimate
/// around its nucleus, so that point is `nucleus - 0.5 * size`.
///
/// Satellite bulbs are disks, centered on their nucleus, and the size
/// estimate is only defined for exponent 2, so both of those are centered
/// on the nucleus itself.
pub fn view_center(nucleus: &Nucleus, exponent: u32) -> BigComplex {
    let position = (nucleus.re.clone(), nucleus.im.clone());
    if exponent != 2 || !is_cardioid(&position, nucleus.period) {
        return position;
    }
    let size = size_estimate(&position, nucleus.period);
    let precision = nucleus.re.precision();
    // -0.5 * size: halve the scale and negate.
    let offset = ComplexExp::new(-size.re, -size.im, size.exp - 1);
    (
        (&nucleus.re + exp_to_big(offset.re, offset.exp))
            .with_precision(precision)
            .value(),
        (&nucleus.im + exp_to_big(offset.im, offset.exp))
            .with_precision(precision)
            .value(),
    )
}

/// One step of the satellite-to-parent climb: `None` when `nucleus` is
/// already a cardioid, or its parent could not be found within
/// `max_distance_log2` of the click `c0`.
fn parent_cardioid_step(
    nucleus: &Nucleus,
    c0: &BigComplex,
    max_distance_log2: f64,
    tolerance_log2: f64,
    precision: usize,
) -> Option<Nucleus> {
    let position = (nucleus.re.clone(), nucleus.im.clone());
    if nucleus.period <= 1 || is_cardioid(&position, nucleus.period) {
        return None;
    }

    // A satellite of period `p` hangs off a parent whose period is a proper
    // divisor of `p`; try the largest (the closest relative) first.
    let mut divisors: Vec<u32> = (1..nucleus.period)
        .filter(|d| nucleus.period.is_multiple_of(*d))
        .collect();
    divisors.reverse();

    for divisor in divisors {
        let Some(parent) = newton_nucleus(&position, divisor, 2, tolerance_log2, precision) else {
            continue;
        };
        if reduce_period(&parent, divisor, 2, tolerance_log2) != divisor {
            continue;
        }
        if distance_log2(&parent, c0) > max_distance_log2 {
            continue;
        }
        // The satellite sits on its parent's boundary, within about one
        // size estimate of the parent's nucleus; the factor of two absorbs
        // the estimate's inaccuracy for disk-like parents.
        let parent_size_log2 = log2_magnitude(&size_estimate(&parent, divisor));
        if distance_log2(&parent, &position) < parent_size_log2 + 1.0 {
            return Some(Nucleus {
                re: parent.0,
                im: parent.1,
                period: divisor,
            });
        }
    }
    None
}

/// The indices `n >= 1` at which `|z_n|` reaches a new minimum, in increasing
/// order, up to escape or `max_iterations`.
fn record_minima(c: &BigComplex, max_iterations: u32, exponent: u32) -> Vec<u32> {
    let mut z = c.clone();
    let mut minimum = complex_to_exp(&z).norm_sqr_exp();
    let mut records = vec![1];

    for index in 2..=max_iterations.max(1) {
        z = step(&z, c, exponent);
        let norm = complex_to_exp(&z).norm_sqr_exp();
        if !exp_value_less_than(norm, (CANDIDATE_ESCAPE_NORM_SQR, 0)) {
            break;
        }
        if exp_value_less_than(norm, minimum) {
            minimum = norm;
            records.push(index);
        }
    }
    records
}

/// Newton's method for `z_period(c) = 0` from `start`. Returns the converged
/// position, or `None` if the iteration escapes, stalls, or runs away.
fn newton_nucleus(
    start: &BigComplex,
    period: u32,
    exponent: u32,
    tolerance_log2: f64,
    precision: usize,
) -> Option<BigComplex> {
    let mut c = start.clone();
    for _ in 0..MAX_NEWTON_STEPS {
        let (z, dc) = orbit_and_derivative(&c, period, exponent)?;
        let delta = divide(&complex_to_exp(&z), &dc)?;
        if delta.is_zero() {
            return Some(c);
        }
        c = (
            (&c.0 - exp_to_big(delta.re, delta.exp))
                .with_precision(precision)
                .value(),
            (&c.1 - exp_to_big(delta.im, delta.exp))
                .with_precision(precision)
                .value(),
        );
        let step_log2 = log2_magnitude(&delta);
        if !step_log2.is_finite() || step_log2 > 4.0 {
            return None;
        }
        if step_log2 < tolerance_log2 {
            return Some(c);
        }
    }
    None
}

/// `z_period(c)` and its derivative `dz/dc`, or `None` if the orbit escapes
/// first.
fn orbit_and_derivative(
    c: &BigComplex,
    period: u32,
    exponent: u32,
) -> Option<(BigComplex, ComplexExp)> {
    let zero = BigFloat::ZERO.with_precision(c.0.precision()).value();
    let mut z: BigComplex = (zero.clone(), zero);
    let mut dc = ComplexExp::ZERO;
    let one = ComplexExp::from_f64s(1.0, 0.0);

    for _ in 0..period {
        let z_exp = complex_to_exp(&z);
        if !exp_value_less_than(z_exp.norm_sqr_exp(), (NEWTON_ESCAPE_NORM_SQR, 0)) {
            return None;
        }
        // d/dc (z^k + c) = k z^(k-1) dz/dc + 1
        let mut factor = ComplexExp::from_f64s(f64::from(exponent), 0.0);
        for _ in 1..exponent {
            factor = factor.mul(&z_exp);
        }
        dc = factor.mul(&dc).add(&one);
        z = step(&z, c, exponent);
    }
    Some((z, dc))
}

/// The smallest divisor `d` of `period` at which the orbit of `nucleus`
/// already returns to zero (within the tolerance, measured as the Newton step
/// `|z_d / z_d'|` — the distance to the period-`d` root).
fn reduce_period(nucleus: &BigComplex, period: u32, exponent: u32, tolerance_log2: f64) -> u32 {
    let zero = BigFloat::ZERO.with_precision(nucleus.0.precision()).value();
    let mut z: BigComplex = (zero.clone(), zero);
    let mut dc = ComplexExp::ZERO;
    let one = ComplexExp::from_f64s(1.0, 0.0);

    for index in 1..period {
        let z_exp = complex_to_exp(&z);
        let mut factor = ComplexExp::from_f64s(f64::from(exponent), 0.0);
        for _ in 1..exponent {
            factor = factor.mul(&z_exp);
        }
        dc = factor.mul(&dc).add(&one);
        z = step(&z, nucleus, exponent);

        if period.is_multiple_of(index) {
            if let Some(delta) = divide(&complex_to_exp(&z), &dc) {
                if delta.is_zero() || log2_magnitude(&delta) < tolerance_log2 + 8.0 {
                    return index;
                }
            }
        }
    }
    period
}

/// Values of the critical orbit `z_1 .. z_{period-1}` at `c`, extended
/// exponent (exponent 2).
fn critical_orbit(c: &BigComplex, period: u32) -> Vec<ComplexExp> {
    let mut values = Vec::with_capacity(period as usize);
    let mut z = c.clone();
    for index in 1..period {
        values.push(complex_to_exp(&z));
        if index + 1 < period {
            z = step(&z, c, 2);
        }
    }
    values
}

/// Size estimate of the period-`period` component with nucleus `c`
/// (exponent 2): a complex number whose magnitude is the component's scale
/// relative to the whole set (1 for the main cardioid) and whose argument is
/// its orientation.
fn size_estimate(c: &BigComplex, period: u32) -> ComplexExp {
    let one = ComplexExp::from_f64s(1.0, 0.0);
    let mut l = one;
    let mut b = one;
    for z in critical_orbit(c, period) {
        l = scale2(&z.mul(&l));
        if let Some(inverse) = divide(&one, &l) {
            b = b.add(&inverse);
        }
    }
    divide(&one, &b.mul(&l).mul(&l)).unwrap_or(ComplexExp::ZERO)
}

/// Whether the period-`period` component with nucleus `c` is a cardioid
/// (a minibrot, or the main cardioid) rather than a disk-like satellite bulb,
/// by the shape estimate `e` (≈ 0 for cardioids, ≈ 1 for disks; exponent 2).
fn is_cardioid(c: &BigComplex, period: u32) -> bool {
    let one = ComplexExp::from_f64s(1.0, 0.0);
    let mut dc = one;
    let mut dz = one;
    let mut dcdc = ComplexExp::ZERO;
    let mut dcdz = ComplexExp::ZERO;
    for z in critical_orbit(c, period) {
        dcdc = scale2(&z.mul(&dcdc).add(&dc.mul(&dc)));
        dcdz = scale2(&z.mul(&dcdz).add(&dc.mul(&dz)));
        dc = scale2(&z.mul(&dc)).add(&one);
        dz = scale2(&z.mul(&dz));
    }
    let (Some(first), Some(second)) = (divide(&dcdc, &scale2(&dc)), divide(&dcdz, &dz)) else {
        return true;
    };
    let Some(estimate) = divide(&first.add(&second), &dc.mul(&dz)) else {
        return true;
    };
    // e = -(...) / (dc dz); compare |e| with |e - 1|.
    let e = ComplexExp::new(-estimate.re, -estimate.im, estimate.exp);
    let e_minus_one = e.add(&ComplexExp::from_f64s(-1.0, 0.0));
    log2_magnitude(&e) < log2_magnitude(&e_minus_one)
}

/// One iteration `z^exponent + c` in arbitrary precision.
fn step(z: &BigComplex, c: &BigComplex, exponent: u32) -> BigComplex {
    if exponent == 2 {
        let re = &z.0 * &z.0 - &z.1 * &z.1 + &c.0;
        let im = (&z.0 * &z.1) * BigFloat::from(2) + &c.1;
        return (re, im);
    }
    let mut power = z.clone();
    for _ in 1..exponent {
        power = (
            &power.0 * &z.0 - &power.1 * &z.1,
            &power.0 * &z.1 + &power.1 * &z.0,
        );
    }
    (power.0 + &c.0, power.1 + &c.1)
}

/// `log2 |a - b|`.
fn distance_log2(a: &BigComplex, b: &BigComplex) -> f64 {
    let difference = (&a.0 - &b.0, &a.1 - &b.1);
    log2_magnitude(&complex_to_exp(&difference))
}

fn log2_magnitude(value: &ComplexExp) -> f64 {
    if value.is_zero() {
        return f64::NEG_INFINITY;
    }
    value.re.hypot(value.im).log2() + value.exp as f64
}

fn scale2(value: &ComplexExp) -> ComplexExp {
    ComplexExp::new(value.re, value.im, value.exp + 1)
}

/// `a / b`, or `None` when `b` is zero.
fn divide(a: &ComplexExp, b: &ComplexExp) -> Option<ComplexExp> {
    if b.is_zero() {
        return None;
    }
    // Mantissas are normalized to [1, 2), so none of these can overflow.
    let denominator = b.re * b.re + b.im * b.im;
    Some(ComplexExp::new(
        (a.re * b.re + a.im * b.im) / denominator,
        (a.im * b.re - a.re * b.im) / denominator,
        a.exp - b.exp,
    ))
}

/// Splits a finite `f64` into an integer mantissa and power-of-two exponent
/// with `x = mantissa * 2^exponent` exactly.
fn f64_parts(x: f64) -> (i64, i64) {
    if x == 0.0 || !x.is_finite() {
        return (0, 0);
    }
    let bits = x.to_bits();
    let sign = if bits >> 63 == 1 { -1 } else { 1 };
    let exponent_field = ((bits >> 52) & 0x7ff) as i64;
    let fraction = (bits & ((1u64 << 52) - 1)) as i64;
    let (mantissa, exponent) = if exponent_field == 0 {
        (fraction, -1074)
    } else {
        (fraction | (1i64 << 52), exponent_field - 1075)
    };
    (sign * mantissa, exponent)
}

/// `mantissa * 2^exponent` as a big float (exact).
fn exp_to_big(mantissa: f64, exponent: i64) -> BigFloat {
    let (integer, shift) = f64_parts(mantissa);
    BigFloat::from_parts(IBig::from(integer), (shift + exponent) as isize)
}

/// A big float as an f64 mantissa and power-of-two exponent, with no range
/// limit (unlike `to_f64`, which underflows past 2^-1074).
fn big_to_exp(value: &BigFloat) -> (f64, i64) {
    let repr = value.repr();
    let significand = repr.significand();
    let bit_length = significand.unsigned_abs().bit_len();
    if bit_length == 0 {
        return (0.0, 0);
    }
    let shift = bit_length.saturating_sub(62);
    let top: IBig = significand >> shift;
    let top = i64::try_from(&top).unwrap_or(0) as f64;
    (top, repr.exponent() as i64 + shift as i64)
}

fn complex_to_exp(value: &BigComplex) -> ComplexExp {
    let (re, re_exp) = big_to_exp(&value.0);
    let (im, im_exp) = big_to_exp(&value.1);
    ComplexExp::new(re, 0.0, re_exp).add(&ComplexExp::new(0.0, im, im_exp))
}

/// Formats a big float as a decimal string (plain or scientific notation;
/// the client normalizes and rounds it).
pub fn to_decimal_string(value: &BigFloat) -> String {
    value.to_decimal().value().to_string()
}
