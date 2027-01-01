//! The orbit of a point: the values z takes as `z -> z^power + c` iterates
//! from 0, which is what every pixel's escape time counts.
//!
//! Called on the page's own thread for every cursor move, so it must be quick.

use num::complex::Complex64;
use serde::Deserialize;
use wasm_bindgen::prelude::*;

use crate::fixed_point::{from_decimal, from_f64, Fixed};
use crate::{coordinates, ESCAPE_RADIUS};

/// Powers up to this are multiplied out; larger ones use the polar form, so
/// that a step's cost does not grow with them.
const MAX_MULTIPLIED_POWER: u32 = 16;

/// Stands in for values too large for an f64: far outside any view, and small
/// enough to draw toward.
const OVERFLOW_MAGNITUDE: f64 = 1e6;

/// Steps before the first value that later ones are compared with.
const FIRST_SAVE: u32 = 8;

/// Limbs of the most precise fixed-point numbers tried, with 992 fraction bits:
/// the most whose error, counted in units of the last bit, still fits an f64.
const MAX_LIMBS: usize = 33;

/// The most work one precision may take, in products of two limbs: about 2 ms.
const MAX_LIMB_PRODUCTS: usize = 2_000_000;

/// Why an orbit ends at its last value.
#[wasm_bindgen]
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum OrbitEnd {
    /// That step left the escape radius.
    Escaped,
    /// It retraces a cycle exactly from there, so it never escapes.
    Repeats,
    /// It goes on, but the step limit was reached or the next step could not
    /// be trusted.
    Stopped,
}

#[wasm_bindgen]
pub struct Orbit {
    values: Vec<Complex64>,
    pub end: OrbitEnd,
}

#[wasm_bindgen]
impl Orbit {
    /// 0, then the value after each step, as alternating real and imaginary
    /// parts.
    pub fn points(&self) -> Vec<f64> {
        self.values.iter().flat_map(|z| [z.re, z.im]).collect()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrbitOptions {
    origin_re: String,
    origin_im: String,
    tile_x: f64,
    tile_y: f64,
    tile_zoom: f64,
    zoom_offset: u32,
    power: u32,
    max_steps: u32,
    tolerance: f64,
}

/// The orbit of the point at a fractional tile position, for up to
/// `max_steps` steps. Every value is within `tolerance` of the exact one: the
/// orbit stops before a step that might not be.
///
/// Near the set's boundary every step magnifies the error in `c` and in the
/// steps before it, so f64 values soon bear no relation to the real orbit, and
/// a deep view's `c` differs from its neighbors' by less than f64 can hold.
/// Orbits that f64 cannot follow are redone in fixed-point arithmetic of as
/// many bits as they take, unless that would hold up the page.
#[wasm_bindgen]
pub fn orbit_at_point(options: JsValue) -> Result<Orbit, JsValue> {
    let options: OrbitOptions = serde_wasm_bindgen::from_value(options)?;
    Ok(compute_orbit(&options))
}

fn compute_orbit(options: &OrbitOptions) -> Orbit {
    let &OrbitOptions {
        tile_x,
        tile_y,
        tile_zoom,
        zoom_offset,
        power,
        max_steps,
        tolerance,
        ..
    } = options;
    let origin = (options.origin_re.as_str(), options.origin_im.as_str());

    let [re, im] = coordinates::point_at_tile(origin, tile_x, tile_y, tile_zoom, zoom_offset);
    let orbit = float_orbit(Complex64::new(re, im), power, max_steps, tolerance);
    if power > MAX_MULTIPLIED_POWER {
        return orbit;
    }
    let precise = [
        fixed_point_orbit::<6>,
        fixed_point_orbit::<10>,
        fixed_point_orbit::<18>,
        fixed_point_orbit::<MAX_LIMBS>,
    ];
    precise.iter().fold(orbit, |orbit, follow| {
        let is_cut_short =
            orbit.end == OrbitEnd::Stopped && orbit.values.len() <= max_steps as usize;
        if is_cut_short {
            follow(options, orbit.values.len()).unwrap_or(orbit)
        } else {
            orbit
        }
    })
}

fn float_orbit(c: Complex64, power: u32, max_steps: u32, tolerance: f64) -> Orbit {
    let mut z = Complex64::new(0.0, 0.0);
    let mut values = vec![z];
    let mut magnitude: f64 = 0.0;
    let mut error = 0.0;
    let c_magnitude = c.re.hypot(c.im);
    if c_magnitude > OVERFLOW_MAGNITUDE {
        values.push(Complex64::from_polar(OVERFLOW_MAGNITUDE, c.arg()));
        return Orbit {
            values,
            end: OrbitEnd::Escaped,
        };
    }
    let exponent = f64::from(power);
    // Brent's cycle detection, as in the renderer: compare with a value saved
    // at ever longer intervals.
    let mut saved = z;
    let mut next_save = FIRST_SAVE;
    // How much the steps since the save magnify a small error. A cycle that
    // magnifies errors is only one until rounding stops hiding that the orbit
    // leaves it, as when c is within an ulp of -2.
    let mut stretch = 1.0;
    let mut end = OrbitEnd::Stopped;

    for step in 1..=max_steps {
        let powered_magnitude = magnitude.powf(exponent);
        if powered_magnitude > OVERFLOW_MAGNITUDE {
            values.push(Complex64::from_polar(
                OVERFLOW_MAGNITUDE,
                z.arg() * exponent,
            ));
            end = OrbitEnd::Escaped;
            break;
        }

        let step_stretch = exponent * magnitude.powf(exponent - 1.0);
        stretch *= step_stretch;
        error = step_stretch * error + f64::EPSILON * (powered_magnitude + c_magnitude);
        if error > tolerance {
            break;
        }

        let powered = if power > MAX_MULTIPLIED_POWER {
            Complex64::from_polar(powered_magnitude, z.arg() * exponent)
        } else {
            (1..power).fold(z, |powered, _| powered * z)
        };
        z = powered + c;
        magnitude = z.re.hypot(z.im);
        values.push(z);
        if magnitude >= ESCAPE_RADIUS {
            end = OrbitEnd::Escaped;
            break;
        }
        if z == saved && stretch < 1.0 {
            end = OrbitEnd::Repeats;
            break;
        }
        if step == next_save {
            saved = z;
            next_save *= 2;
            stretch = 1.0;
        }
    }
    Orbit { values, end }
}

/// `float_orbit` in fixed-point arithmetic. Chaotic orbits lose about a bit per
/// step, so the longest can still stop early. Returns nothing for a `c` that is
/// malformed or too large, and when `MAX_LIMB_PRODUCTS` would not take it past
/// the `known_values` of a lower precision.
fn fixed_point_orbit<const N: usize>(options: &OrbitOptions, known_values: usize) -> Option<Orbit> {
    let products = match options.power {
        2 => 3,
        power => 4 * power.saturating_sub(1).max(1) as usize,
    };
    let affordable_steps = MAX_LIMB_PRODUCTS / (products * N * N);
    if affordable_steps < known_values {
        return None;
    }
    let bits = Fixed::<N>::BITS;
    let offset = coordinates::offset_at_tile(options.tile_x, options.tile_y, options.tile_zoom);
    let along = |origin: &str, offset: f64| {
        let offset = from_f64(offset, -i64::from(options.zoom_offset), bits);
        Fixed::<N>::from_units(&(from_decimal(origin, bits).ok()? + offset))
    };
    let c = [
        along(&options.origin_re, offset[0])?,
        along(&options.origin_im, offset[1])?,
    ];
    Some(iterate_fixed_point(
        c,
        options.power,
        options.max_steps.min(affordable_steps as u32),
        options.tolerance,
    ))
}

fn iterate_fixed_point<const N: usize>(
    c: [Fixed<N>; 2],
    power: u32,
    max_steps: u32,
    tolerance: f64,
) -> Orbit {
    let mut z = [Fixed::ZERO; 2];
    let mut values = vec![Complex64::new(0.0, 0.0)];
    let mut magnitude: f64 = 0.0;
    let exponent = f64::from(power);
    // In units of the last bit, as is the tolerance.
    let mut error = 0.0;
    let error_limit = tolerance * 2f64.powi(Fixed::<N>::BITS as i32);
    let mut saved = z;
    let mut next_save = FIRST_SAVE;
    // As in `float_orbit`. At the highest precision an exact match is taken at
    // its word, for the points that do land on such a cycle, like -2 and i.
    let mut stretch = 1.0;
    let mut end = OrbitEnd::Stopped;

    for step in 1..=max_steps {
        // Each multiplication rounds by up to a bit per part, which the ones
        // after it magnify; `c` adds its own.
        let step_stretch = exponent * magnitude.powf(exponent - 1.0);
        stretch *= step_stretch;
        error =
            step_stretch * error + 2.0 * exponent * magnitude.max(1.0).powf(exponent - 2.0) + 2.0;
        if error > error_limit {
            break;
        }

        let powered = if power == 2 {
            [z[0] * z[0] - z[1] * z[1], (z[0] * z[1]).double()]
        } else {
            (1..power).fold(z, |powered, _| {
                [
                    powered[0] * z[0] - powered[1] * z[1],
                    powered[0] * z[1] + powered[1] * z[0],
                ]
            })
        };
        z = [powered[0] + c[0], powered[1] + c[1]];
        let value = Complex64::new(z[0].to_f64(), z[1].to_f64());
        magnitude = value.re.hypot(value.im);
        values.push(value);
        if magnitude >= ESCAPE_RADIUS {
            end = OrbitEnd::Escaped;
            break;
        }
        if z == saved && (stretch < 1.0 || N == MAX_LIMBS) {
            end = OrbitEnd::Repeats;
            break;
        }
        if step == next_save {
            saved = z;
            next_save *= 2;
            stretch = 1.0;
        }
    }
    Orbit { values, end }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The orbit of a point near the world origin's tile position.
    fn orbit(re: &str, im: &str, power: u32, max_steps: u32) -> Orbit {
        compute_orbit(&OrbitOptions {
            origin_re: re.to_string(),
            origin_im: im.to_string(),
            tile_x: 2.56,
            tile_y: 2.56,
            tile_zoom: 2.0,
            zoom_offset: 300,
            power,
            max_steps,
            tolerance: 1e-3,
        })
    }

    #[test]
    fn follows_orbits_to_their_end() {
        // 0, 1, 2, 5: the last is outside the escape radius.
        let escaping = orbit("1", "0", 2, 100);
        assert_eq!(escaping.points(), [0.0, 0.0, 1.0, 0.0, 2.0, 0.0, 5.0, 0.0]);
        assert_eq!(escaping.end, OrbitEnd::Escaped);

        assert_eq!(orbit("-1", "0", 2, 100).end, OrbitEnd::Repeats);
        assert_eq!(orbit("-0.1", "0.1", 5, 1000).end, OrbitEnd::Repeats);

        let limited = orbit("-0.75", "0.01", 2, 20);
        assert_eq!(limited.end, OrbitEnd::Stopped);
        assert_eq!(limited.values.len(), 21);
    }

    #[test]
    fn overflowing_powers_escape() {
        for power in [1000, 1_000_000_000] {
            let orbit = orbit("-1.2", "0.4", power, 10);
            assert_eq!(orbit.end, OrbitEnd::Escaped);
            assert!(orbit.values.iter().all(|z| z.is_finite()));
        }
    }

    #[test]
    fn points_far_outside_escape_at_once() {
        for re in ["1e14", "-1e300", "1e400"] {
            let orbit = orbit(re, "0", 2, 10);
            assert_eq!(orbit.end, OrbitEnd::Escaped);
            assert_eq!(orbit.values.len(), 2);
            assert!(orbit.values.iter().all(|z| z.is_finite()));
        }
    }

    #[test]
    fn long_chaotic_orbits_stop_within_budget() {
        // Chaotic on the real axis, so neither ever ends.
        for (re, power) in [("-1.5", 2), ("-1.116805557762", 6)] {
            let float = float_orbit(Complex64::new(re.parse().unwrap(), 0.0), power, 5000, 1e-3);
            let orbit = orbit(re, "0", power, 5000);
            assert_eq!(orbit.end, OrbitEnd::Stopped);
            assert!(orbit.values.len() > float.values.len());
            assert!(orbit.values.len() < 5000);
        }
    }

    #[test]
    fn chaotic_orbits_need_the_fixed_point_fallback() {
        let c = Complex64::new(-1.7689, 0.0011);
        let float = float_orbit(c, 2, 400, 1e-3);
        let precise = orbit("-1.7689", "0.0011", 2, 400);
        assert!(precise.values.len() >= float.values.len());
        for (a, b) in float.values.iter().zip(&precise.values) {
            assert!((a - b).norm() < 2e-3);
        }
        // c = -2 stays on the boundary forever; its neighbor, which an f64
        // cannot tell from it, leaves after one more step per two bits.
        let near = orbit(&format!("-2.{}1", "0".repeat(40)), "0", 2, 400);
        assert_eq!(near.end, OrbitEnd::Escaped);
        assert!((60..80).contains(&near.values.len()));
    }

    fn fixed<const N: usize>(re: &str, im: &str) -> [Fixed<N>; 2] {
        [re, im]
            .map(|text| Fixed::from_units(&from_decimal(text, Fixed::<N>::BITS).unwrap()).unwrap())
    }

    #[test]
    fn cycles_that_magnify_errors_need_an_exact_match() {
        for (re, im) in [("-2", "0"), ("0", "1")] {
            let low = iterate_fixed_point(fixed::<6>(re, im), 2, 400, 1e-3);
            assert_eq!(low.end, OrbitEnd::Stopped);
            let high = iterate_fixed_point(fixed::<MAX_LIMBS>(re, im), 2, 400, 1e-3);
            assert_eq!(high.end, OrbitEnd::Repeats);
        }
    }

    #[test]
    fn agrees_with_itself_at_higher_precision() {
        let (re, im) = ("-0.743643887037", "0.131825904205");
        for power in [2, 3, 7] {
            let low = iterate_fixed_point(fixed::<6>(re, im), power, 60, 1e-6);
            let high = iterate_fixed_point(fixed::<18>(re, im), power, 60, 1e-6);
            for (a, b) in low.values.iter().zip(&high.values) {
                assert!((a - b).norm() < 1e-6);
            }
        }
    }
}
