//! The CPU's share of a tile the GPU renders: the reference orbit its shader
//! perturbs, each pixel's distance from it, and the escape values of what
//! comes back. The shader itself is in `client/js/gpuPerturb.js`.

use num::complex::Complex64;
use wasm_bindgen::prelude::*;

use crate::fixed_point::{from_decimal, from_f64, Fixed};
use crate::float_exp::ldexp;
use crate::perturbation::tile_coordinate_offset;
use crate::{smoothed_escape_value, ESCAPE_RADIUS};

/// The world origin's tile coordinate at zoom 0, on both axes: where
/// `tile_coordinate_offset` is 0.
const ORIGIN_TILE: f64 = 0.64;

/// The tile position `[x, y]` of the reference orbit for a tile centered at
/// `x`, `y`: the center of the `block` by `block` tiles that hold it. Empty for
/// the world origin itself, which serves its own block and, with `block` 0,
/// every tile.
#[wasm_bindgen]
pub fn gpu_reference_tile(x: f64, y: f64, zoom: i32, block: u32) -> Vec<f64> {
    if block == 0 {
        return Vec::new();
    }
    let size = f64::from(block);
    let block_of = |tile: f64| (tile / size).floor();
    let (x, y) = (block_of(x), block_of(y));
    let origin = block_of(ldexp(ORIGIN_TILE, i64::from(zoom)));
    if x == origin && y == origin {
        return Vec::new();
    }
    vec![(x + 0.5) * size, (y + 0.5) * size]
}

/// A reference orbit as the shader reads it.
#[wasm_bindgen]
pub struct GpuReferenceOrbit {
    values: Vec<f32>,
    margins: Vec<f32>,
}

#[wasm_bindgen]
impl GpuReferenceOrbit {
    /// Each value as a rounded part and the remainder, `[re, im, re, im]`, and
    /// then an entry with a 1 in its first place, which marks the end.
    pub fn values(&self) -> Vec<f32> {
        self.values.clone()
    }

    /// By how much each value's squared magnitude exceeds the squared escape
    /// radius, scaled like the pixel distances.
    pub fn margins(&self) -> Vec<f32> {
        self.margins.clone()
    }
}

/// The orbit of the point at `tile` (from `gpu_reference_tile`): 0, c, and so
/// on until it escapes or has `length` steps.
#[wasm_bindgen]
pub fn gpu_reference_orbit(
    origin_re: &str,
    origin_im: &str,
    tile: &[f64],
    zoom: i32,
    zoom_offset: u32,
    length: usize,
    delta_scale: f64,
) -> Result<GpuReferenceOrbit, String> {
    // Errors stay below a pixel for orbits of any length the GPU takes on.
    let bits = (i64::from(zoom) + i64::from(zoom_offset)).max(0) as usize + 64;
    let options = ReferenceOptions {
        origin: [origin_re, origin_im],
        offset: reference_offset(tile, zoom),
        zoom_offset,
        length,
        delta_scale,
    };
    if bits <= Fixed::<6>::BITS {
        reference_orbit::<6>(&options)
    } else if bits <= Fixed::<10>::BITS {
        reference_orbit::<10>(&options)
    } else {
        Err("too deep for a GPU reference orbit".to_string())
    }
}

struct ReferenceOptions<'a> {
    origin: [&'a str; 2],
    /// From the origin, before the deep-zoom scale.
    offset: [f64; 2],
    zoom_offset: u32,
    length: usize,
    delta_scale: f64,
}

/// A reference's offset from the world origin, before the deep-zoom scale.
fn reference_offset(tile: &[f64], zoom: i32) -> [f64; 2] {
    match tile {
        &[x, y] => [
            tile_coordinate_offset(x, zoom),
            -tile_coordinate_offset(y, zoom),
        ],
        _ => [0.0, 0.0],
    }
}

fn reference_orbit<const N: usize>(
    options: &ReferenceOptions,
) -> Result<GpuReferenceOrbit, String> {
    let &ReferenceOptions {
        origin,
        offset,
        zoom_offset,
        length,
        delta_scale,
    } = options;
    let bits = Fixed::<N>::BITS;
    let along = |axis: usize| {
        let origin = from_decimal(origin[axis], bits)?;
        Fixed::<N>::from_units(&(origin + from_f64(offset[axis], -i64::from(zoom_offset), bits)))
            .ok_or("coordinate out of range")
            .map_err(String::from)
    };
    let c = [along(0)?, along(1)?];
    let radius_squared = ESCAPE_RADIUS * ESCAPE_RADIUS;
    let fixed_radius_squared =
        Fixed::<N>::from_units(&from_f64(radius_squared, 0, bits)).expect("a small number");
    let mut values = vec![0.0; 4];
    let mut margins = vec![(-radius_squared * delta_scale) as f32];
    let mut z = c;
    while margins.len() <= length {
        // Rounded from the exact value: an orbit value near 0 (a deep minibrot)
        // or a margin near 0 (a tile on the edge between two escape counts) can
        // be as small as the pixel distances themselves.
        let re = z[0].to_f64();
        let im = z[1].to_f64();
        let (high_re, high_im) = (re as f32, im as f32);
        values.extend([
            high_re,
            high_im,
            (re - f64::from(high_re)) as f32,
            (im - f64::from(high_im)) as f32,
        ]);
        let re_squared = z[0] * z[0];
        let im_squared = z[1] * z[1];
        let margin = re_squared + im_squared - fixed_radius_squared;
        margins.push((margin.to_f64() * delta_scale) as f32);
        if re * re + im * im > radius_squared {
            break;
        }
        z = [
            re_squared - im_squared + c[0],
            (z[0] * z[1]).double() + c[1],
        ];
    }
    values.extend([1.0, 0.0, 0.0, 0.0]);
    Ok(GpuReferenceOrbit { values, margins })
}

/// The distance of every column and then every row of a tile's pixels from the
/// reference at `tile`, times `delta_scale`. `bounds` is
/// `[x_min, x_max, y_min, y_max]` in tile coordinates.
#[wasm_bindgen]
pub fn gpu_pixel_deltas(
    bounds: &[f64],
    tile: &[f64],
    zoom: i32,
    zoom_offset: u32,
    width: usize,
    height: usize,
    delta_scale: f64,
) -> Vec<f32> {
    let [reference_re, reference_im] = reference_offset(tile, zoom);
    let scale = ldexp(1.0, -i64::from(zoom_offset));
    let along = |from: f64, to: f64, pixels: usize, reference: f64| {
        let step = (to - from) / (pixels - 1) as f64;
        (0..pixels).map(move |pixel| {
            ((from + step * pixel as f64 - reference) * scale * delta_scale) as f32
        })
    };
    let offset = |coordinate| tile_coordinate_offset(coordinate, zoom);
    along(offset(bounds[0]), offset(bounds[1]), width, reference_re)
        .chain(along(
            -offset(bounds[2]),
            -offset(bounds[3]),
            height,
            reference_im,
        ))
        .collect()
}

/// A tile's escape values, and the lowest and highest iteration counts among
/// its escaped pixels (-1 when there are none).
#[wasm_bindgen]
pub struct GpuEscapeValues {
    values: Vec<f32>,
    pub min_iter: i32,
    pub max_iter: i32,
}

#[wasm_bindgen]
impl GpuEscapeValues {
    pub fn values(&self) -> Vec<f32> {
        self.values.clone()
    }
}

/// Reads the shader's output: three words per pixel, the iteration count plus
/// one below the tile's `tag` (from bit `count_bits` up), then the last value
/// of z as two f32s. Returns nothing when a pixel lacks the tag, which means
/// that one of the tile's jobs was lost.
#[wasm_bindgen]
pub fn gpu_escape_values(
    words: &[u32],
    tag: u32,
    count_bits: u32,
    max_iterations: u32,
    smooth_coloring: bool,
) -> Option<GpuEscapeValues> {
    let (mut min_iter, mut max_iter) = (u32::MAX, 0);
    let values = words
        .as_chunks::<3>()
        .0
        .iter()
        .map(|&[word, re, im]| {
            if word >> count_bits != tag {
                return None;
            }
            let iterations = (word & ((1 << count_bits) - 1)).checked_sub(1)?;
            if iterations >= max_iterations {
                return Some(f32::INFINITY);
            }
            min_iter = min_iter.min(iterations);
            max_iter = max_iter.max(iterations);
            let z = Complex64::new(f64::from(f32::from_bits(re)), f64::from(f32::from_bits(im)));
            Some(smoothed_escape_value(iterations, z, max_iterations, 2, smooth_coloring) as f32)
        })
        .collect::<Option<Vec<f32>>>()?;
    let has_escaped = min_iter != u32::MAX;
    Some(GpuEscapeValues {
        values,
        min_iter: if has_escaped { min_iter as i32 } else { -1 },
        max_iter: if has_escaped { max_iter as i32 } else { -1 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_references_at_block_centers() {
        // The origin is at tile 2.56 at zoom 2.
        assert!(gpu_reference_tile(2.5, 2.5, 2, 1).is_empty());
        assert_eq!(gpu_reference_tile(3.5, 2.5, 2, 1), [3.5, 2.5]);
        assert_eq!(gpu_reference_tile(5.5, 2.5, 2, 4), [6.0, 2.0]);
        assert!(gpu_reference_tile(5.5, 2.5, 2, 0).is_empty());
    }

    #[test]
    fn orbits_start_at_zero_and_end_where_they_escape() {
        let orbit = gpu_reference_orbit("1", "0.5", &[], 12, 40, 100, 1.0).unwrap();
        // 0, c = 1 + 0.5i, c² + c = 1.75 + 1.5i, then 1.8125 + 5.75i.
        let high: Vec<f32> = orbit
            .values
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|z| [z[0], z[1]])
            .collect();
        assert_eq!(
            high,
            [0.0, 0.0, 1.0, 0.5, 1.75, 1.5, 1.8125, 5.75, 1.0, 0.0]
        );
        assert_eq!(orbit.margins.len(), 4);
        assert_eq!(orbit.margins[..2], [-9.0, -7.75]);
        assert!(orbit.margins[3] > 0.0);

        let bounded = gpu_reference_orbit("-1", "0", &[], 12, 40, 50, 1.0).unwrap();
        assert_eq!(bounded.margins.len(), 51);
    }

    #[test]
    fn references_match_the_pixels_around_them() {
        // The pixels of a tile are as far from its center on either side.
        let deltas = gpu_pixel_deltas(
            &[2621.0, 2622.0, 2621.0, 2622.0],
            &[2621.5, 2621.5],
            12,
            40,
            5,
            5,
            1.0,
        );
        assert_eq!(deltas.len(), 10);
        assert_eq!(deltas[2], 0.0);
        assert_eq!(deltas[0], -deltas[4]);
        assert!(deltas[0] < 0.0 && deltas[5] > 0.0);
    }

    #[test]
    fn reads_counts_and_spots_lost_jobs() {
        let word = |tag: u32, iterations: u32| (tag << 17) + iterations + 1;
        let z = 3f32.to_bits();
        let words = [word(5, 7), z, 0, word(5, 100), 0, 0, word(5, 9), z, 0];
        let tile = gpu_escape_values(&words, 5, 17, 100, true).unwrap();
        assert_eq!(tile.values[0], 7.0);
        assert_eq!(tile.values[1], f32::INFINITY);
        assert_eq!((tile.min_iter, tile.max_iter), (7, 9));
        assert!(gpu_escape_values(&words, 6, 17, 100, true).is_none());

        let interior = gpu_escape_values(&words[3..6], 5, 17, 100, true).unwrap();
        assert_eq!((interior.min_iter, interior.max_iter), (-1, -1));
    }
}
