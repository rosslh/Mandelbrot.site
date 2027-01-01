//! Where the map is in the complex plane: conversions between Leaflet tile
//! positions, f64 points and arbitrary-precision decimal coordinates.
//!
//! The point at a tile position is `origin + offset * 2^-zoom_offset`, with
//! the origin as decimal strings and the offset from
//! `tile_coordinate_offset`, as the renderer places its pixels. Imaginary
//! parts grow upward and tile positions downward.

use std::f64::consts::LOG10_2;

use dashu::base::{BitTest, Signed, UnsignedAbs};
use dashu::integer::{IBig, UBig};
use wasm_bindgen::prelude::*;

use crate::fixed_point::{f64_parts, parse_decimal_parts, power_of_ten, ratio_to_f64};
use crate::float_exp::ldexp;
use crate::perturbation;

/// Bits below the zoom level that address a position within a pixel.
const SUB_PIXEL_BITS: f64 = 32.0;

/// Largest decimal exponent accepted either way; the digits are written out.
const MAX_DECIMAL_EXPONENT: i64 = 100_000;

/// Decimal places needed to address a pixel at an effective zoom, with enough
/// more that reading a coordinate back lands on the same spot.
fn decimal_places(effective_zoom: f64, extra_bits: f64) -> i64 {
    let bits = effective_zoom.max(0.0) + SUB_PIXEL_BITS + extra_bits;
    ((bits * LOG10_2).ceil() as i64).max(6)
}

/// Decimal places a readout at the cursor can meaningfully show at an
/// effective zoom: those that tell pixels apart (2^-(zoom + 5) at 200px
/// tiles), and one more.
#[wasm_bindgen]
pub fn display_decimal_places(effective_zoom: f64) -> u32 {
    (((effective_zoom.max(0.0) + 8.0) * LOG10_2).ceil() as u32).max(3)
}

/// Size of a tile unit in the plane before the deep-zoom scale. The zoom is
/// fractional while a pinch is under way.
fn tile_scale(zoom: f64) -> f64 {
    if zoom.fract() == 0.0 {
        ldexp(perturbation::TILE_SPACE_SCALE, 2 - zoom as i64)
    } else {
        perturbation::TILE_SPACE_SCALE * (2.0 - zoom).exp2()
    }
}

fn offset_at(tile_coordinate: f64, zoom: f64) -> f64 {
    tile_coordinate * tile_scale(zoom) - 4.0
}

fn tile_at(offset: f64, zoom: f64) -> f64 {
    (offset + 4.0) / tile_scale(zoom)
}

/// The offset of a tile position from the world origin as `[re, im]`, before
/// the deep-zoom scale.
pub fn offset_at_tile(x: f64, y: f64, zoom: f64) -> [f64; 2] {
    [offset_at(x, zoom), -offset_at(y, zoom)]
}

/// The tile position `[x, y]` at an offset from the world origin, which is
/// given before the deep-zoom scale.
#[wasm_bindgen]
pub fn tile_at_offset(re: f64, im: f64, zoom: f64) -> Vec<f64> {
    vec![tile_at(re, zoom), tile_at(-im, zoom)]
}

/// The distance in the plane from one tile position to another as
/// `[re, im]`, before the deep-zoom scale.
#[wasm_bindgen]
pub fn offset_between_tiles(from_x: f64, from_y: f64, to_x: f64, to_y: f64, zoom: f64) -> Vec<f64> {
    let from = offset_at_tile(from_x, from_y, zoom);
    let to = offset_at_tile(to_x, to_y, zoom);
    vec![to[0] - from[0], to[1] - from[1]]
}

/// The point at a tile position as f64s `[re, im]`. Neighboring pixels of a
/// deep view share one.
pub fn point_at_tile(
    origin: (&str, &str),
    x: f64,
    y: f64,
    zoom: f64,
    zoom_offset: u32,
) -> [f64; 2] {
    let [re, im] = offset_at_tile(x, y, zoom);
    let along = |origin: &str, offset: f64| {
        origin.trim().parse().unwrap_or(0.0) + ldexp(offset, -i64::from(zoom_offset))
    };
    [along(origin.0, re), along(origin.1, im)]
}

/// The f64 point at a tile position; see `point_at_tile`.
#[wasm_bindgen]
pub fn float_coordinates_at_tile(
    origin_re: &str,
    origin_im: &str,
    x: f64,
    y: f64,
    zoom: f64,
    zoom_offset: u32,
) -> Vec<f64> {
    point_at_tile((origin_re, origin_im), x, y, zoom, zoom_offset).to_vec()
}

/// The point at a tile position as plain decimal strings `[re, im]`, rounded
/// well below a pixel.
#[wasm_bindgen]
pub fn coordinates_at_tile(
    origin_re: &str,
    origin_im: &str,
    x: f64,
    y: f64,
    zoom: f64,
    zoom_offset: u32,
) -> Result<Vec<String>, String> {
    let places = decimal_places(zoom + f64::from(zoom_offset), 0.0);
    let [re, im] = offset_at_tile(x, y, zoom);
    Ok(vec![
        offset_decimal(origin_re, re, zoom_offset, places)?,
        offset_decimal(origin_im, im, zoom_offset, places)?,
    ])
}

/// The tile position `[x, y]` of decimal coordinates: the inverse of
/// `coordinates_at_tile`. The distance from the origin is taken exactly, so
/// this holds at any depth for a point near the view.
#[wasm_bindgen]
pub fn tile_at_coordinates(
    origin_re: &str,
    origin_im: &str,
    re: &str,
    im: &str,
    zoom: f64,
    zoom_offset: u32,
) -> Result<Vec<f64>, String> {
    Ok(tile_at_offset(
        scaled_difference(re, origin_re, zoom_offset)?,
        scaled_difference(im, origin_im, zoom_offset)?,
        zoom,
    ))
}

/// Rounds a coordinate to as many decimal places as `coordinates_at_tile`
/// keeps at an effective zoom, and `extra_bits` more, in plain notation.
#[wasm_bindgen]
pub fn round_coordinate(
    value: &str,
    effective_zoom: f64,
    extra_bits: f64,
) -> Result<String, String> {
    offset_decimal(value, 0.0, 0, decimal_places(effective_zoom, extra_bits))
}

/// Complex-plane distance between a tile render's pixels; see
/// `perturbation::pixel_spacing`. The finer of the two axes. `zoom` is a tile
/// zoom, so whole even during a pinch.
#[wasm_bindgen]
pub fn tile_pixel_spacing(
    tile_width: f64,
    tile_height: f64,
    zoom: i32,
    zoom_offset: u32,
    image_width: usize,
    image_height: usize,
) -> f64 {
    let along = |size, pixels| perturbation::pixel_spacing(0.0, size, zoom, zoom_offset, pixels);
    along(tile_width, image_width).min(along(tile_height, image_height))
}

/// Whether the CPU draws a tile with this pixel spacing in plain f64, rather
/// than with the slower perturbation renderer.
#[wasm_bindgen]
pub fn is_direct_pixel_spacing(pixel_spacing: f64) -> bool {
    pixel_spacing >= perturbation::MIN_DIRECT_PIXEL_SPACING
}

/// A parsed decimal, with values too small to matter replaced by zero and
/// ones too large to write out refused.
fn bounded_decimal(text: &str) -> Result<(IBig, i64), String> {
    let (digits, scale) = parse_decimal_parts(text)?;
    let length = text.len() as i64;
    if digits == IBig::ZERO || scale > MAX_DECIMAL_EXPONENT + length {
        return Ok((IBig::ZERO, 0));
    }
    if scale < -MAX_DECIMAL_EXPONENT {
        return Err(format!("coordinate out of range: {text}"));
    }
    Ok((digits, scale))
}

/// `origin + offset * 2^-zoom_offset` in plain notation, rounded to `places`
/// decimal places with halves away from zero.
fn offset_decimal(
    origin: &str,
    offset: f64,
    zoom_offset: u32,
    places: i64,
) -> Result<String, String> {
    if !offset.is_finite() {
        return Err(format!("invalid coordinate offset: {offset}"));
    }
    let (digits, scale) = bounded_decimal(origin)?;
    let (mantissa, exponent) = f64_parts(offset);
    let exponent = exponent - i64::from(zoom_offset);

    // digits * 10^-scale + mantissa * 2^exponent over a common denominator.
    let denominator = power_of_ten(scale.max(0)) << (-exponent).max(0) as usize;
    let numerator = ((digits * power_of_ten((-scale).max(0))) << (-exponent).max(0) as usize)
        + ((IBig::from(mantissa) * power_of_ten(scale.max(0))) << exponent.max(0) as usize);

    let doubled = numerator.clone().unsigned_abs() * power_of_ten(places) * 2u8;
    let rounded = (doubled + &denominator) / (denominator * 2u8);
    Ok(plain_notation(&rounded, numerator.is_negative(), places))
}

/// `units * 10^-places`, without trailing zeros.
fn plain_notation(units: &UBig, is_negative: bool, places: i64) -> String {
    if units.bit_len() == 0 {
        return "0".to_string();
    }
    let places = places as usize;
    let digits = format!("{:0>width$}", units.to_string(), width = places + 1);
    let (whole, fraction) = digits.split_at(digits.len() - places);
    let fraction = fraction.trim_end_matches('0');
    let sign = if is_negative { "-" } else { "" };
    let point = if fraction.is_empty() { "" } else { "." };
    format!("{sign}{whole}{point}{fraction}")
}

/// `(value - origin) * 2^zoom_offset`, exact until it becomes an f64.
fn scaled_difference(value: &str, origin: &str, zoom_offset: u32) -> Result<f64, String> {
    let (value, value_scale) = bounded_decimal(value)?;
    let (origin, origin_scale) = bounded_decimal(origin)?;
    let scale = value_scale.max(origin_scale).max(0);
    let difference =
        value * power_of_ten(scale - value_scale) - origin * power_of_ten(scale - origin_scale);
    Ok(ratio_to_f64(
        &difference,
        &power_of_ten(scale),
        i64::from(zoom_offset),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_halves_away_from_zero_in_plain_notation() {
        let round = |text, places| offset_decimal(text, 0.0, 0, places).unwrap();
        assert_eq!(round("0.125", 2), "0.13");
        assert_eq!(round("-0.125", 2), "-0.13");
        assert_eq!(round("1.20", 4), "1.2");
        assert_eq!(round("-3e2", 4), "-300");
        assert_eq!(round("-0.00001", 3), "0");
        assert_eq!(round("1e-999999999", 6), "0");
        assert!(offset_decimal("1e999999999", 0.0, 0, 6).is_err());
        assert!(offset_decimal("0", f64::NAN, 0, 6).is_err());
    }

    #[test]
    fn keeps_the_digits_that_matter() {
        // 2^-(zoom + 32) at least, and for the readout 2^-(zoom + 5).
        let third = format!("0.{}", "3".repeat(80));
        let places =
            |zoom, extra_bits| round_coordinate(&third, zoom, extra_bits).unwrap().len() - 2;
        assert_eq!(
            [places(0.0, 0.0), places(68.0, 0.0), places(68.0, 32.0)],
            [10, 31, 40]
        );
        assert_eq!(places(-5.0, 0.0), 10);
        assert_eq!(round_coordinate("-1.5e-1", 0.0, 0.0).unwrap(), "-0.15");
        assert_eq!([-3.0, 0.0, 92.0].map(display_decimal_places), [3, 3, 31]);
    }

    #[test]
    fn adds_offsets_exactly() {
        assert_eq!(offset_decimal("-0.5", 0.75, 1, 6).unwrap(), "-0.125");
        // 2^-200, which an f64 sum would lose.
        assert_eq!(
            offset_decimal("1", 1.0, 200, 64).unwrap(),
            "1.0000000000000000000000000000000000000000000000000000000000006223"
        );
    }

    #[test]
    fn coordinates_lead_back_to_their_tile() {
        let origin = ("-1.7433419053321", "0.0000907687489");
        for (zoom, zoom_offset) in [(3.0, 0), (12.0, 40), (12.0, 400), (10.37, 90)] {
            let (x, y) = (0.64 * 2f64.powf(zoom) + 0.3, 0.64 * 2f64.powf(zoom) - 1.7);
            let point = coordinates_at_tile(origin.0, origin.1, x, y, zoom, zoom_offset).unwrap();
            let back =
                tile_at_coordinates(origin.0, origin.1, &point[0], &point[1], zoom, zoom_offset)
                    .unwrap();
            assert!((back[0] - x).abs() < 1e-6 && (back[1] - y).abs() < 1e-6);
        }
    }

    #[test]
    fn places_points_like_the_renderer() {
        for zoom in [0, 3, 12, 17] {
            let [re, im] = offset_at_tile(2.3, 1.1, f64::from(zoom));
            assert_eq!(re, perturbation::tile_coordinate_offset(2.3, zoom));
            assert_eq!(im, -perturbation::tile_coordinate_offset(1.1, zoom));
        }
    }

    #[test]
    fn finds_the_finer_axis() {
        assert_eq!(tile_pixel_spacing(1.0, 1.0, 2, 0, 200, 400), 1.0 / 256.0);
        assert!(is_direct_pixel_spacing(0.5f64.powi(50)));
        assert!(!is_direct_pixel_spacing(0.5f64.powi(51)));
    }
}
