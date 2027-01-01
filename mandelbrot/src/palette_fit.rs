//! Fitting the palette to what is in view: the distribution of the visible
//! escape values, the iteration range the palette spans, and the
//! histogram-coloring table.

use js_sys::Float32Array;
use wasm_bindgen::prelude::*;

/// Buckets of the histogram over the view's iteration range; at a typical
/// spread of a few thousand iterations each covers a few.
const BUCKETS: usize = 1024;

/// The palette's ceiling is the value below which this share of the escaped
/// pixels falls, because a handful of pixels can escape at far higher counts
/// than the rest (filaments grazing the set near the iteration cap) and would
/// compress everything else into the bottom of the gradient.
///
/// The share must stay in true-outlier territory: pixels are counted by area,
/// and on wide views the fast-escaping exterior dominates. At 99% the full-set
/// view fits its ceiling to about 21 of 199 iterations, crushing the boundary
/// glow. Thin filaments cut the other way: their bright pixels hug a nearly
/// one-dimensional curve, so even a 0.01% tail clips real structure. Since a
/// percentile cannot tell a speck from a filament, each pixel first counts as
/// no brighter than the brightest of its 8 neighbors: a lone bright pixel
/// collapses to its surroundings, while connected structure, and the glow along
/// the set's boundary (interior neighbors are infinite), keeps its value. That
/// leaves the percentile only the residual tail to trim, about 14 pixels on a
/// full screen.
const CEILING_SHARE: f64 = 0.99999;

/// The same for the floor, against a few stray fast-escaping pixels. The low
/// side is far less skewed, so a much larger share is safe.
const FLOOR_SHARE: f64 = 0.005;

/// Entries in a histogram-coloring table: enough that interpolating between
/// them stays far below a visible color step, and few enough to send with
/// every tile.
const PALETTE_CDF_SIZE: usize = 256;

/// The viewport in tile coordinates.
#[derive(Clone, Copy)]
struct View {
    x_min: f64,
    x_max: f64,
    y_min: f64,
    y_max: f64,
}

/// A rendered tile: it spans one unit of tile space from `x`, `y`.
#[derive(Clone, Copy)]
struct Tile {
    x: f64,
    y: f64,
    width: usize,
    height: usize,
    min_iter: f64,
    max_iter: f64,
}

/// The pixels along one axis whose centers are inside the viewport, as the
/// first and one past the last.
fn visible_span(view_min: f64, view_max: f64, tile: f64, size: usize) -> (usize, usize) {
    let pixels = size as f64;
    let first = ((view_min - tile) * pixels - 0.5).ceil().max(0.0);
    let end = ((view_max - tile) * pixels - 0.5).floor().min(pixels - 1.0) + 1.0;
    (first as usize, end.max(0.0) as usize)
}

/// A tile's visible pixels as column and row spans, if it has any.
fn visible_pixels(view: &View, tile: &Tile) -> Option<[(usize, usize); 2]> {
    let columns = visible_span(view.x_min, view.x_max, tile.x, tile.width);
    let rows = visible_span(view.y_min, view.y_max, tile.y, tile.height);
    (columns.0 < columns.1 && rows.0 < rows.1).then_some([columns, rows])
}

/// The distribution of the visible escape values. Each pixel counts for
/// 1 / (1 + r²), where r is its distance from the view's center, 1 at the
/// viewport's mid-edges: the structure being looked at dominates and the edges
/// only nudge the fit.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ViewHistogram {
    /// The range the buckets span: every iteration count in the visible tiles,
    /// before the fit trims its ends.
    min: f64,
    max: f64,
    /// The heaviest bucket.
    peak: f64,
    /// The total weight of the escaped pixels, and of those in the set, which
    /// the buckets leave out.
    escaped_mass: f64,
    interior_mass: f64,
    /// The weighted median escape value, to within a bucket. The distribution
    /// is heavily skewed, so a mean would sit above most of it.
    median: f64,
    /// The iteration range to spread the palette over.
    fitted: Range,
    buckets: Vec<f64>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
struct Range {
    min: f64,
    max: f64,
}

/// Measures the view from the escape values of its tiles. `view` is
/// `[x_min, x_max, y_min, y_max]` in tile coordinates; `tiles` holds
/// `[x, y, width, height, min_iter, max_iter]` for each tile. Returns the
/// `ViewHistogram` as an object, or null when no tile is visible.
#[wasm_bindgen]
pub fn view_histogram(
    view: &[f64],
    tiles: &[f64],
    values: Vec<Float32Array>,
) -> Result<JsValue, JsValue> {
    let &[x_min, x_max, y_min, y_max] = view else {
        return Ok(JsValue::NULL);
    };
    let tiles: Vec<Tile> = tiles
        .as_chunks::<6>()
        .0
        .iter()
        .map(|&[x, y, width, height, min_iter, max_iter]| Tile {
            x,
            y,
            width: width as usize,
            height: height as usize,
            min_iter,
            max_iter,
        })
        .collect();
    let histogram = measure_view(
        &View {
            x_min,
            x_max,
            y_min,
            y_max,
        },
        &tiles,
        |tile, buffer| {
            let values = &values[tile];
            buffer.resize(values.length() as usize, 0.0);
            values.copy_to(buffer);
        },
    );
    histogram.map_or(Ok(JsValue::NULL), |histogram| {
        serde_wasm_bindgen::to_value(&histogram).map_err(JsValue::from)
    })
}

/// `load` puts a tile's values in the buffer, which is reused between tiles.
fn measure_view(
    view: &View,
    tiles: &[Tile],
    mut load: impl FnMut(usize, &mut Vec<f32>),
) -> Option<ViewHistogram> {
    let visible: Vec<_> = tiles
        .iter()
        .enumerate()
        .filter_map(|(index, tile)| visible_pixels(view, tile).map(|pixels| (index, tile, pixels)))
        .collect();
    let (min, max) = visible
        .iter()
        .map(|(_, tile, _)| (tile.min_iter, tile.max_iter))
        .reduce(|(min, max), (tile_min, tile_max)| (min.min(tile_min), max.max(tile_max)))?;
    let max = max.max(min + 1.0);

    let mut counts = Counts {
        min,
        scale: BUCKETS as f64 / (max - min),
        buckets: vec![0.0; BUCKETS],
        escaped_mass: 0.0,
        interior_mass: 0.0,
    };
    let mut values = Vec::new();
    for (index, tile, pixels) in visible {
        load(index, &mut values);
        if values.len() == tile.width * tile.height {
            count_tile(&mut counts, &values, view, tile, pixels);
        }
    }

    Some(ViewHistogram {
        min,
        max,
        peak: counts.buckets.iter().copied().fold(0.0, f64::max),
        escaped_mass: counts.escaped_mass,
        interior_mass: counts.interior_mass,
        median: median(&counts.buckets, counts.escaped_mass, min, max),
        fitted: fitted_range(&counts.buckets, counts.escaped_mass, min, max),
        buckets: counts.buckets,
    })
}

struct Counts {
    min: f64,
    scale: f64,
    buckets: Vec<f64>,
    escaped_mass: f64,
    interior_mass: f64,
}

/// Each value's maximum with its left and right neighbors.
fn widen_row(row: &[f32], widened: &mut [f32]) {
    let last = row.len() - 1;
    widened[0] = row[0].max(row[1.min(last)]);
    widened[last] = row[last].max(row[last.saturating_sub(1)]);
    for (window, output) in row.windows(3).zip(&mut widened[1..]) {
        *output = window[0].max(window[1]).max(window[2]);
    }
}

/// Adds a tile's visible pixels. Not inlined, so that the browser can swap in
/// optimized code between tiles.
#[inline(never)]
fn count_tile(
    counts: &mut Counts,
    values: &[f32],
    view: &View,
    tile: &Tile,
    [(x0, x1), (y0, y1)]: [(usize, usize); 2],
) {
    let center = |min: f64, max: f64| (min + max) / 2.0;
    let half = |min: f64, max: f64| if max > min { (max - min) / 2.0 } else { 1.0 };
    let distance_squared = |pixel: usize, pixels: usize, tile: f64, min: f64, max: f64| {
        let position = tile + (pixel as f64 + 0.5) / pixels as f64;
        ((position - center(min, max)) / half(min, max)).powi(2)
    };
    let column_distances: Vec<f64> = (x0..x1)
        .map(|x| distance_squared(x, tile.width, tile.x, view.x_min, view.x_max))
        .collect();

    // The widened rows above, at and below the current one. Neighbors count
    // whether or not they are visible, but not across a tile's edge.
    let width = tile.width;
    let row_values = |y: usize| &values[y * width..][..width];
    let outside = vec![f32::NEG_INFINITY; width];
    let mut above = outside.clone();
    let mut current = outside.clone();
    let mut below = outside.clone();
    if y0 > 0 {
        widen_row(row_values(y0 - 1), &mut current);
    }
    widen_row(row_values(y0), &mut below);

    for y in y0..y1 {
        std::mem::swap(&mut above, &mut current);
        std::mem::swap(&mut current, &mut below);
        if y + 1 < tile.height {
            widen_row(row_values(y + 1), &mut below);
        } else {
            below.copy_from_slice(&outside);
        }
        let row = row_values(y);
        let row_weight = 1.0 + distance_squared(y, tile.height, tile.y, view.y_min, view.y_max);

        let columns = row[x0..x1]
            .iter()
            .zip(&above[x0..x1])
            .zip(&below[x0..x1])
            .zip(&column_distances);
        for (column, (((&value, &above), &below), &distance)) in columns.enumerate() {
            let weight = 1.0 / (row_weight + distance);
            if !value.is_finite() {
                counts.interior_mass += weight;
                continue;
            }
            let mut capped = value;
            if value > above && value > below {
                let x = x0 + column;
                let left = if x > 0 { row[x - 1] } else { f32::NEG_INFINITY };
                let right = row.get(x + 1).copied().unwrap_or(f32::NEG_INFINITY);
                capped = value.min(above.max(below).max(left).max(right));
            }
            // Smoothing can nudge a value slightly outside the whole iteration
            // counts, which the conversion and `min` clamp.
            let bucket = ((f64::from(capped) - counts.min) * counts.scale) as usize;
            counts.buckets[bucket.min(BUCKETS - 1)] += weight;
            counts.escaped_mass += weight;
        }
    }
}

fn bucket_edge(bucket: f64, min: f64, max: f64) -> f64 {
    min + bucket * (max - min) / BUCKETS as f64
}

/// Trims the range's ends to whole iterations by `FLOOR_SHARE` and
/// `CEILING_SHARE`.
fn fitted_range(buckets: &[f64], mass: f64, min: f64, max: f64) -> Range {
    if max - min < 2.0 || mass == 0.0 {
        return Range { min, max };
    }
    let (mut floor, mut ceiling) = (None, max);
    let mut cumulative = 0.0;
    for (bucket, weight) in buckets.iter().enumerate() {
        cumulative += weight;
        if floor.is_none() && cumulative >= mass * FLOOR_SHARE {
            floor = Some(bucket_edge(bucket as f64, min, max).floor());
        }
        if cumulative >= mass * CEILING_SHARE {
            ceiling = bucket_edge((bucket + 1) as f64, min, max).ceil();
            break;
        }
    }
    let floor = floor.unwrap_or(min);
    Range {
        min: floor,
        max: ceiling.max(floor + 1.0),
    }
}

fn median(buckets: &[f64], mass: f64, min: f64, max: f64) -> f64 {
    if mass <= 0.0 {
        return min;
    }
    let mut cumulative = 0.0;
    let bucket = buckets.iter().position(|weight| {
        cumulative += weight;
        cumulative >= mass / 2.0
    });
    bucket.map_or(min, |bucket| bucket_edge(bucket as f64 + 0.5, min, max))
}

/// The histogram-coloring table for a palette window: entry k is the share of
/// the window's visible pixels below the value k / (size - 1) of the way
/// through it, so that equal stretches of the palette cover equal areas of the
/// picture (see `apply_palette_cdf`). It spans exactly the window, so a
/// narrowed window spends the whole palette on that slice.
///
/// `strength` (0..1) blends the table toward the linear mapping. Both are
/// monotone and fix 0 and 1, so every blend is too.
///
/// Returns nothing, which means the exact linear mapping, at strength 0 and
/// when the window holds no escaped pixels.
#[wasm_bindgen]
pub fn palette_cdf(
    buckets: &[f64],
    min: f64,
    max: f64,
    window_min: f64,
    window_max: f64,
    strength: f64,
) -> Option<Vec<f32>> {
    if strength <= 0.0 || window_max <= window_min || max <= min {
        return None;
    }
    let blend = strength.min(1.0);

    // The weight of all buckets before each one.
    let mut cumulative = vec![0.0];
    for weight in buckets {
        cumulative.push(cumulative[cumulative.len() - 1] + weight);
    }
    let mass_below = |value: f64| {
        let position = (value - min) / (max - min) * buckets.len() as f64;
        if position <= 0.0 {
            0.0
        } else if position >= buckets.len() as f64 {
            cumulative[buckets.len()]
        } else {
            let bucket = position as usize;
            cumulative[bucket] + position.fract() * buckets[bucket]
        }
    };

    let low = mass_below(window_min);
    let span = mass_below(window_max) - low;
    if span <= 0.0 {
        return None;
    }
    let last = PALETTE_CDF_SIZE - 1;
    let mut cdf: Vec<f32> = (0..=last)
        .map(|entry| {
            let linear = entry as f64 / last as f64;
            let value = window_min + (window_max - window_min) * linear;
            let equalized = (mass_below(value) - low) / span;
            ((1.0 - blend) * linear + blend * equalized) as f32
        })
        .collect();
    // So that the window's ends land on the palette's.
    cdf[0] = 0.0;
    cdf[last] = 1.0;
    Some(cdf)
}

/// Interpolates between two iteration counts on a logarithmic scale.
fn interpolate_iterations(from: f64, to: f64, along: f64) -> f64 {
    let (from, to) = (from.max(1.0).ln(), to.max(1.0).ln());
    (from + (to - from) * along).exp()
}

/// JavaScript's `Math.round`, as the palette settings are rounded.
fn round_half_up(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// The palette range of each of an animation's frames, as `[min, max]` pairs,
/// from ranges fitted at some of them: `anchors` holds `[frame, min, max]` in
/// ascending order. Between two anchors the range is interpolated in log
/// space, since iteration counts grow geometrically with depth; beyond the
/// outermost ones it stays as it is. Empty without anchors.
#[wasm_bindgen]
pub fn animation_palette_ranges(anchors: &[f64], frames: usize) -> Vec<f64> {
    let (anchors, _) = anchors.as_chunks::<3>();
    let (Some(first), Some(last)) = (anchors.first(), anchors.last()) else {
        return Vec::new();
    };
    (0..frames)
        .flat_map(|frame| {
            let frame = frame as f64;
            if frame <= first[0] {
                return [first[1], first[2]];
            }
            if frame >= last[0] {
                return [last[1], last[2]];
            }
            let upper = anchors.partition_point(|anchor| anchor[0] < frame);
            let (from, to) = (anchors[upper - 1], anchors[upper]);
            let along = (frame - from[0]) / (to[0] - from[0]);
            let min = round_half_up(interpolate_iterations(from[1], to[1], along));
            let max = round_half_up(interpolate_iterations(from[2], to[2], along));
            [min, max.max(min + 1.0)]
        })
        .collect()
}

/// A manual palette window re-expressed for every frame of an animation as the
/// same slice of that frame's fitted range (`ranges`, from
/// `animation_palette_ranges`). The window describes the iteration counts of
/// the view at `target_frame`, which it reproduces there; shallower frames
/// escape orders of magnitude sooner and would clamp to one end of the
/// palette. Empty when that view has no usable range.
#[wasm_bindgen]
pub fn relative_palette_ranges(
    ranges: &[f64],
    target_frame: usize,
    window_min: f64,
    window_max: f64,
) -> Vec<f64> {
    let (ranges, _) = ranges.as_chunks::<2>();
    let Some(&[target_min, target_max]) = ranges.get(target_frame) else {
        return Vec::new();
    };
    let target_span = target_max - target_min;
    if target_span <= 0.0 {
        return Vec::new();
    }
    let low = (window_min - target_min) / target_span;
    let high = (window_max - target_min) / target_span;
    ranges
        .iter()
        .flat_map(|&[min, max]| {
            let from = round_half_up(min + low * (max - min));
            let to = round_half_up(min + high * (max - min));
            [from, to.max(from + 1.0)]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNIT_VIEW: View = View {
        x_min: 0.0,
        x_max: 1.0,
        y_min: 0.0,
        y_max: 1.0,
    };

    fn measure(values: &[f32], width: usize, view: &View) -> Option<ViewHistogram> {
        let finite = || {
            values
                .iter()
                .filter(|v| v.is_finite())
                .map(|&v| f64::from(v))
        };
        let tile = Tile {
            x: 0.0,
            y: 0.0,
            width,
            height: values.len() / width,
            min_iter: finite().fold(f64::INFINITY, f64::min).floor(),
            max_iter: finite().fold(0.0, f64::max).ceil(),
        };
        measure_view(view, &[tile], |_, buffer| {
            buffer.clear();
            buffer.extend_from_slice(values);
        })
    }

    #[test]
    fn a_lone_bright_pixel_does_not_hold_the_ceiling_up() {
        let mut values: Vec<f32> = (0..10_000).map(|i| 10.0 + (i % 100) as f32).collect();
        values[5_050] = 50_000.0;
        let speck = measure(&values, 100, &UNIT_VIEW).unwrap();
        assert!(speck.fitted.max < 200.0);

        // Two that touch are structure.
        values[5_151] = 50_000.0;
        let pair = measure(&values, 100, &UNIT_VIEW).unwrap();
        assert_eq!(pair.fitted.max, 50_000.0);
    }

    #[test]
    fn counts_only_visible_pixels_and_weights_the_center() {
        let values: Vec<f32> = (0..400)
            .map(|i| if i % 20 < 10 { 5.0 } else { f32::INFINITY })
            .collect();
        let all = measure(&values, 20, &UNIT_VIEW).unwrap();
        assert!((all.escaped_mass - all.interior_mass).abs() < 1e-9);

        let left = View {
            x_max: 0.5,
            ..UNIT_VIEW
        };
        let left = measure(&values, 20, &left).unwrap();
        assert_eq!(left.interior_mass, 0.0);
        assert!(left.escaped_mass > 0.5 * 200.0 && left.escaped_mass < 200.0);

        let elsewhere = View {
            x_min: 3.0,
            x_max: 4.0,
            ..UNIT_VIEW
        };
        assert!(measure(&values, 20, &elsewhere).is_none());
    }

    #[test]
    fn handles_flat_and_tiny_tiles() {
        let flat = measure(&[7.0; 9], 3, &UNIT_VIEW).unwrap();
        assert_eq!(flat.fitted, Range { min: 7.0, max: 8.0 });
        assert!(measure(&[7.0], 1, &UNIT_VIEW).is_some());
        assert!(measure(&[7.0, 9.0], 1, &UNIT_VIEW).is_some());
    }

    #[test]
    fn the_table_equalizes_the_window() {
        // Three quarters of the mass in the lower half.
        let buckets = [3.0, 3.0, 1.0, 1.0];
        let table = palette_cdf(&buckets, 0.0, 4.0, 0.0, 4.0, 1.0).unwrap();
        assert_eq!((table[0], table[255]), (0.0, 1.0));
        assert!((table[127] - 0.75).abs() < 0.01);
        assert!(table.is_sorted());

        let half = palette_cdf(&buckets, 0.0, 4.0, 0.0, 4.0, 0.5).unwrap();
        assert!((half[127] - 0.625).abs() < 0.01);

        assert!(palette_cdf(&buckets, 0.0, 4.0, 0.0, 4.0, 0.0).is_none());
        assert!(palette_cdf(&buckets, 0.0, 4.0, 5.0, 9.0, 1.0).is_none());
        assert!(palette_cdf(&buckets, 0.0, 4.0, 2.0, 2.0, 1.0).is_none());
    }

    #[test]
    fn animation_ranges_follow_their_anchors() {
        let ranges = animation_palette_ranges(&[1.0, 10.0, 100.0, 3.0, 1000.0, 10_000.0], 5);
        assert_eq!(
            ranges,
            [10.0, 100.0, 10.0, 100.0, 100.0, 1000.0, 1000.0, 10_000.0, 1000.0, 10_000.0]
        );
        assert!(animation_palette_ranges(&[], 5).is_empty());

        let relative = relative_palette_ranges(&ranges, 4, 1900.0, 5500.0);
        assert_eq!(relative[8..], [1900.0, 5500.0]);
        assert_eq!(relative[..2], [19.0, 55.0]);
        assert!(relative_palette_ranges(&ranges, 9, 0.0, 1.0).is_empty());
    }
}
