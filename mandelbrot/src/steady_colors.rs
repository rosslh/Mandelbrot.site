//! Steady colors for zoom animations (issue #57): one mapping from escape
//! value to palette position shared by every frame, so a point keeps its color
//! while the camera moves.
//!
//! The on-screen mapping only describes the target view's iteration counts;
//! everything a shallower frame shows sits below its window and would clamp to
//! one color. So the mapping is extended downward: below the window the palette
//! keeps running backwards, at a rate measured from the frames themselves.

use js_sys::Float32Array;
use wasm_bindgen::prelude::*;

use crate::ColoringOptions;

// Histogram bins grow geometrically with the escape value, because iteration
// counts grow geometrically with depth: fine enough for the few iterations a
// full-set view spans, without needing millions of bins for a deep one. The
// shift keeps the first bins finite and covers smoothed values that dip
// slightly below zero.
const BIN_GROWTH: f64 = 1.005;
const BIN_SHIFT: f64 = 8.0;
const LOWEST_VALUE: f64 = -5.0;
/// A frame that is nearly all interior has very few escaped pixels, which would
/// each count as a large share of it and stretch the palette around them.
/// Frames are normalized as if at least this fraction had escaped.
const MIN_ESCAPED_FRACTION: f64 = 0.05;
/// On-screen mass below which the bottom of the window counts as empty. A
/// manual window can start far below anything in view, and the on-screen table
/// is flat there, so the extension takes over from where the mass begins.
const EMPTY_MASS: f64 = 0.001;

/// An iteration range that the palette is spread over.
#[derive(Clone, Copy)]
pub struct Window {
    pub min: f64,
    pub max: f64,
}

impl Window {
    /// The width, kept above zero so that a collapsed manual window still maps:
    /// everything above it takes the palette's top end, as on screen.
    fn span(self) -> f64 {
        (self.max - self.min).max(f64::EPSILON)
    }
}

/// The shared mapping: palette position by escape value, where the on-screen
/// window spans 0..1 and the extension runs below 0.
///
/// The page builds it and the workers use it, so it travels between them as a
/// list of numbers (see `to_numbers`).
pub struct SteadyMapping {
    window: Window,
    /// Where the extension takes over, going down.
    start: f64,
    /// The fully equalized on-screen table over the window, sampled uniformly.
    table: Vec<f64>,
    /// Positions at the bin edges below `start`, nearest first.
    extension: Vec<f64>,
}

/// How many bins below the start of the extension a value lies.
fn bins_below(value: f64, log_start: f64) -> f64 {
    (log_start - (value.max(LOWEST_VALUE) + BIN_SHIFT).ln()) / BIN_GROWTH.ln()
}

/// Linear interpolation into `table` at a fractional index, clamped to it.
fn lookup(table: &[f64], index: f64) -> f64 {
    let last = table.len() - 1;
    if index <= 0.0 {
        return table[0];
    }
    if index >= last as f64 {
        return table[last];
    }
    let lower = index as usize;
    table[lower] + (table[lower + 1] - table[lower]) * index.fract()
}

/// The on-screen table with the slider's blend toward linear undone, so the
/// equalized part can be shared across frames while the linear part follows
/// each frame's own window. A missing table is the linear mapping.
fn fully_equalized(palette_cdf: &[f32], strength: f64) -> Vec<f64> {
    if palette_cdf.len() < 2 || strength <= 0.0 {
        return vec![0.0, 1.0];
    }
    let last = palette_cdf.len() - 1;
    let mut table = vec![0.0; palette_cdf.len()];
    for entry in 1..last {
        let linear = entry as f64 / last as f64;
        let equalized = (f64::from(palette_cdf[entry]) - (1.0 - strength) * linear) / strength;
        // Undoing the blend magnifies rounding; keep the table nondecreasing.
        table[entry] = equalized.max(table[entry - 1]).min(1.0);
    }
    table[last] = 1.0;
    table
}

impl SteadyMapping {
    /// Builds the mapping from the on-screen window and histogram-coloring
    /// table (empty for none), blended at `strength` (0..1). `extend` gives it
    /// the frames sampled across the zoom.
    fn on_screen(window: Window, palette_cdf: &[f32], strength: f64) -> SteadyMapping {
        let table = fully_equalized(palette_cdf, strength);
        let last = table.len() - 1;
        let first = (0..last)
            .find(|&entry| table[entry + 1] > EMPTY_MASS)
            .unwrap_or(last);
        SteadyMapping {
            window,
            start: window.min + first as f64 / last as f64 * (window.max - window.min),
            extension: vec![table[first]],
            table,
        }
    }

    /// Measures the extension. Going down one bin, the position drops by
    /// Σh² / Σh, where h is the bin's share of each frame's escaped pixels: the
    /// average share, weighted toward the frames where that bin is most
    /// visible. That brings every depth close to the palette spread equalizing
    /// it alone would give.
    fn extend(&mut self, frames: usize, mut load: impl FnMut(usize, &mut Vec<f32>)) {
        if self.start <= LOWEST_VALUE {
            return;
        }
        let log_start = (self.start + BIN_SHIFT).ln();
        let bins = bins_below(LOWEST_VALUE, log_start).ceil() as usize;
        let mut sums = vec![0.0; bins];
        let mut squares = vec![0.0; bins];
        let mut values = Vec::new();
        for frame in 0..frames {
            load(frame, &mut values);
            let (counts, escaped) = self.count_bins(&values, log_start, bins);
            if escaped == 0 {
                continue;
            }
            let total = f64::from(escaped).max(values.len() as f64 * MIN_ESCAPED_FRACTION);
            for (bin, count) in counts.into_iter().enumerate() {
                let share = f64::from(count) / total;
                sums[bin] += share;
                squares[bin] += share * share;
            }
        }
        let mut position = self.extension[0];
        for (sum, square) in sums.into_iter().zip(squares) {
            if sum > 0.0 {
                position -= square / sum;
            }
            self.extension.push(position);
        }
    }

    /// The escaped pixels in each bin below the start, and in all.
    #[inline(never)]
    fn count_bins(&self, values: &[f32], log_start: f64, bins: usize) -> (Vec<u32>, u32) {
        let mut counts = vec![0; bins];
        let mut escaped = 0;
        for &value in values.iter().filter(|value| value.is_finite()) {
            escaped += 1;
            if f64::from(value) < self.start {
                let bin = bins_below(f64::from(value), log_start) as usize;
                counts[bin.min(bins - 1)] += 1;
            }
        }
        (counts, escaped)
    }

    fn to_numbers(&self) -> Vec<f64> {
        let mut numbers = vec![
            self.window.min,
            self.window.max,
            self.start,
            self.table.len() as f64,
        ];
        numbers.extend(&self.table);
        numbers.extend(&self.extension);
        numbers
    }

    /// The inverse of `to_numbers`.
    pub fn from_numbers(numbers: &[f64]) -> Option<SteadyMapping> {
        let (&[min, max, start, table_length], rest) = numbers.split_first_chunk()?;
        let (table, extension) = rest.split_at_checked(table_length as usize)?;
        (!table.is_empty() && !extension.is_empty()).then(|| SteadyMapping {
            window: Window { min, max },
            start,
            table: table.to_vec(),
            extension: extension.to_vec(),
        })
    }

    /// Colors one frame through the mapping: returns stand-in values and the
    /// options that recolor them. The frame's own linear window, which the
    /// strength blends the mapping with, is the one in `coloring`; at strength
    /// 1 it has no effect. On the target frame, whose window is the on-screen
    /// one, the blend is exactly the on-screen mapping.
    ///
    /// The recolor path maps 0..1 across a window and then repeats the palette,
    /// so it cannot run below the window's start. Instead the whole pattern,
    /// density and offset included, is resolved here into a distance along the
    /// repeating palette, shifted up by a whole number of its
    /// two-palette-length periods to stay positive, and handed over as values
    /// that map one-to-one.
    pub fn color_frame(
        &self,
        values: &[f32],
        strength: f64,
        coloring: &ColoringOptions,
    ) -> (Vec<f32>, ColoringOptions) {
        let frame_window = Window {
            min: f64::from(coloring.palette_min_iter),
            max: f64::from(coloring.palette_max_iter),
        };
        let density = f64::from(coloring.color_density.max(1));
        // A single pass rotates with a seam where the palette's ends meet
        // instead of folding back, and a full turn is no shift at all (see
        // `apply_color_cycles`). Skipping one palette length past the seam
        // reproduces that jump in the folding pattern, and does nothing for
        // cyclical palettes, which wrap.
        let is_single_pass = density == 1.0;
        let offset = if is_single_pass {
            coloring.palette_offset % 1.0
        } else {
            coloring.palette_offset
        };
        let rotates = is_single_pass && offset > 0.0;

        let lowest = strength * self.extension[self.extension.len() - 1];
        let shift = 2.0 * ((-lowest * density).max(0.0) / 2.0).ceil();
        let length = shift + density + 2.0;

        let log_start = (self.start + BIN_SHIFT).ln();
        let table_scale = (self.table.len() - 1) as f64 / self.window.span();
        let stand_ins = values
            .iter()
            .map(|&value| {
                if !value.is_finite() {
                    return value;
                }
                let value = f64::from(value);
                let shared = if value < self.start {
                    lookup(&self.extension, bins_below(value, log_start))
                } else {
                    lookup(&self.table, (value - self.window.min) * table_scale)
                };
                let linear = ((value - frame_window.min) / frame_window.span()).clamp(0.0, 1.0);
                let position = (1.0 - strength) * linear + strength * shared;
                let mut along = position * density + offset;
                if rotates && along >= 1.0 {
                    along += 1.0;
                }
                (along + shift) as f32
            })
            .collect();

        let coloring = ColoringOptions {
            palette_min_iter: 0,
            palette_max_iter: length as i32,
            color_density: length as u32,
            palette_offset: 0.0,
            palette_cdf: None,
            ..coloring.clone()
        };
        (stand_ins, coloring)
    }
}

/// Builds the mapping the frames of an animation share, from the on-screen
/// palette window and histogram-coloring table (empty for none), blended at
/// `strength` (0..1), and the escape values of frames sampled across the zoom.
/// The result is for `IndexedSamples::steady_color_table`.
#[wasm_bindgen]
pub fn steady_mapping(
    window_min: f64,
    window_max: f64,
    palette_cdf: &[f32],
    strength: f64,
    frames: Vec<Float32Array>,
) -> Vec<f64> {
    let window = Window {
        min: window_min,
        max: window_max,
    };
    let mut mapping = SteadyMapping::on_screen(window, palette_cdf, strength);
    mapping.extend(frames.len(), |frame, buffer| {
        buffer.resize(frames[frame].length() as usize, 0.0);
        frames[frame].copy_to(buffer);
    });
    mapping.to_numbers()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recolor_values;

    const WINDOW: Window = Window {
        min: 100.0,
        max: 500.0,
    };

    fn coloring(density: u32, offset: f64) -> ColoringOptions {
        ColoringOptions {
            palette: "turbo".to_string(),
            reverse_colors: false,
            shift_hue_amount: 0.0,
            saturate_amount: 0.0,
            lighten_amount: 0.0,
            color_space: 2,
            palette_min_iter: 100,
            palette_max_iter: 500,
            color_density: density,
            distance_estimate: false,
            atom_domain: false,
            palette_cdf: None,
            palette_offset: offset,
        }
    }

    fn mapping(palette_cdf: &[f32], strength: f64) -> SteadyMapping {
        let frames: [Vec<f32>; 2] = [
            (0..1000).map(|i| i as f32 / 10.0).collect(),
            (0..1000).map(|i| 50.0 + i as f32 / 5.0).collect(),
        ];
        let mut mapping = SteadyMapping::on_screen(WINDOW, palette_cdf, strength);
        mapping.extend(2, |frame, buffer| buffer.clone_from(&frames[frame]));
        mapping
    }

    #[test]
    fn keeps_the_on_screen_colors() {
        let table: Vec<f32> = (0..256).map(|i| (i as f32 / 255.0).powi(2)).collect();
        let values: Vec<f32> = (110..500).map(|value| value as f32 + 0.3).collect();
        for (density, offset) in [(1, 0.0), (1, 0.3), (3, 0.0), (3, 0.3)] {
            let plain = coloring(density, offset);
            let (stand_ins, steady) = mapping(&table, 1.0).color_frame(&values, 1.0, &plain);
            let on_screen = ColoringOptions {
                palette_cdf: Some(table.clone()),
                ..plain
            };
            let expected = recolor_values(&values, &on_screen);
            let actual = recolor_values(&stand_ins, &steady);
            let off = expected
                .iter()
                .zip(&actual)
                .filter(|(a, b)| a.abs_diff(**b) > 2);
            // The table's first entries are below the empty mass, where the
            // extension takes over, and a rounding can cross the seam.
            assert!(off.count() < 3 * 20, "density {density}, offset {offset}");
        }
    }

    #[test]
    fn keeps_running_below_the_window() {
        let mapping = mapping(&[], 1.0);
        let (values, _) = mapping.color_frame(&[99.0, 50.0, 10.0, 0.0], 1.0, &coloring(1, 0.0));
        assert!(values.windows(2).all(|pair| pair[0] > pair[1]));
        assert!(values[3] >= 0.0);
    }

    #[test]
    fn survives_the_trip_to_a_worker() {
        let mapping = mapping(&[], 1.0);
        let numbers = mapping.to_numbers();
        let copy = SteadyMapping::from_numbers(&numbers).unwrap();
        assert_eq!(copy.to_numbers(), numbers);
        assert!(SteadyMapping::from_numbers(&numbers[..5]).is_none());
    }
}
