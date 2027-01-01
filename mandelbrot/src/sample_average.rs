//! Turns a zoom animation's samples into indices into a color table, and
//! averages them down to output pixels, for `client/js/layerTile.ts`.
//!
//! Averaging colors, rather than escape values, is what removes the sparkle:
//! the average of two distant escape values is a color neither sample has.

use wasm_bindgen::prelude::*;

use crate::steady_colors::SteadyMapping;
use crate::{recolor_values, ColoringOptions};

/// Entries in a tile's color table, per repetition of the palette: looking
/// colors up is far cheaper than coloring every sample for every frame.
const TABLE_SIZE: usize = 4096;
const MAX_TABLE_SIZE: usize = 32768;

/// Red, green and blue in linear light. The fourth channel is unused and only
/// makes a color fill a SIMD register.
type Color = [f32; 4];

#[inline(always)]
fn add_scaled(sum: &mut Color, color: &Color, weight: f32) {
    for channel in 0..4 {
        sum[channel] += color[channel] * weight;
    }
}

/// Which samples each output pixel averages along one axis: `taps` weights
/// per pixel, the first of them for the sample at the pixel's start.
struct AxisFilter {
    starts: Vec<usize>,
    // Padded with zeros.
    weights: Vec<f32>,
    taps: usize,
}

impl AxisFilter {
    /// Every sample that each of `pixels` pixels from `first_pixel` overlaps,
    /// weighted by how much. The frame is `frame_size` pixels long and samples
    /// are counted from its center; the tile has `samples` of them from
    /// `first_sample`.
    fn new(
        first_pixel: f64,
        pixels: usize,
        frame_size: f64,
        samples_per_pixel: f64,
        first_sample: f64,
        samples: usize,
    ) -> Self {
        let taps = samples_per_pixel.ceil() as usize + 1;
        assert!(taps <= samples);
        let mut starts = Vec::with_capacity(pixels);
        let mut weights = Vec::with_capacity(pixels * taps);
        for pixel in 0..pixels {
            let from =
                (first_pixel + pixel as f64 - frame_size / 2.0) * samples_per_pixel - first_sample;
            let to = from + samples_per_pixel;
            // Kept inside the tile when the last tap has no weight.
            let start = from.floor().min((samples - taps) as f64);
            assert!(start >= 0.0);
            starts.push(start as usize);
            weights.extend((0..taps).map(|tap| {
                let tap = start + tap as f64;
                let overlap = to.min(tap + 1.0) - from.max(tap);
                (overlap.max(0.0) / samples_per_pixel) as f32
            }));
        }
        AxisFilter {
            starts,
            weights,
            taps,
        }
    }

    fn pixels(&self) -> impl Iterator<Item = (usize, &[f32])> + '_ {
        self.starts
            .iter()
            .copied()
            .zip(self.weights.chunks_exact(self.taps))
    }
}

/// Averages one row of samples across, into one color per output pixel.
fn average_row(row: &[u16], table: &[Color], across: &AxisFilter, output: &mut [Color]) {
    for ((start, weights), output) in across.pixels().zip(output) {
        let samples = &row[start..start + weights.len()];
        // Two running sums, so an addition need not wait for the previous one.
        let mut even = [0.0; 4];
        let mut odd = [0.0; 4];
        let (sample_pairs, last_sample) = samples.as_chunks::<2>();
        let (weight_pairs, last_weight) = weights.as_chunks::<2>();
        for (samples, weights) in sample_pairs.iter().zip(weight_pairs) {
            add_scaled(&mut even, &table[samples[0] as usize], weights[0]);
            add_scaled(&mut odd, &table[samples[1] as usize], weights[1]);
        }
        if let ([sample], [weight]) = (last_sample, last_weight) {
            add_scaled(&mut even, &table[*sample as usize], *weight);
        }
        add_scaled(&mut even, &odd, 1.0);
        *output = even;
    }
}

// Steps in the table that converts linear light to sRGB bytes.
const FROM_LINEAR_STEPS: usize = 16384;

thread_local! {
    static TO_LINEAR: [f32; 256] = std::array::from_fn(|byte| {
        let encoded = byte as f64 / 255.0;
        (if encoded <= 0.04045 {
            encoded / 12.92
        } else {
            ((encoded + 0.055) / 1.055).powf(2.4)
        }) as f32
    });
    static FROM_LINEAR: Vec<u8> = (0..=FROM_LINEAR_STEPS)
        .map(|step| {
            let linear = step as f64 / FROM_LINEAR_STEPS as f64;
            let encoded = if linear <= 0.003_130_8 {
                linear * 12.92
            } else {
                1.055 * linear.powf(1.0 / 2.4) - 0.055
            };
            (encoded * 255.0).round() as u8
        })
        .collect();
}

// Segments per doubling in the lookup below, as a power of two: about as fine
// as the entries of a table spanning a few hundred iterations.
const SEGMENT_BITS: u32 = 12;
const SEGMENT_SHIFT: u32 = f32::MANTISSA_DIGITS - 1 - SEGMENT_BITS;

/// The segment `1 + distance` falls into.
#[inline(always)]
fn segment(shifted: f32) -> usize {
    ((shifted.to_bits() - 1f32.to_bits()) >> SEGMENT_SHIFT) as usize
}

/// Each value's nearest table entry, for entries evenly spaced in
/// `ln(1 + distance from lowest)` up to `log_span`; values that are not finite
/// get `size`. Taking a logarithm per sample is slow, so the leading bits of
/// `1 + distance`, which already step logarithmically, look up the entry at the
/// start of a short segment. The boundaries between entries then settle which
/// entry it is.
fn index_logarithmically(values: &[f32], lowest: f32, log_span: f64, size: usize) -> Vec<u16> {
    let last = size - 1;
    // The distance at which each entry gives way to the next one.
    let mut boundaries = vec![f64::INFINITY; size];
    if log_span > 0.0 {
        for (entry, boundary) in boundaries[..last].iter_mut().enumerate() {
            *boundary = ((entry as f64 + 0.5) / last as f64 * log_span).exp_m1();
        }
    }

    let mut entry = 0;
    // One spare segment, in case the highest distance rounds up.
    let segment_entries: Vec<u16> = (0..segment(log_span.exp() as f32) as u32 + 2)
        .map(|segment| {
            let start = f32::from_bits(1f32.to_bits() + (segment << SEGMENT_SHIFT));
            while f64::from(start) - 1.0 >= boundaries[entry] {
                entry += 1;
            }
            entry as u16
        })
        .collect();

    values
        .iter()
        .map(|&value| {
            if !value.is_finite() {
                return size as u16;
            }
            let distance = f64::from(value) - f64::from(lowest);
            let mut entry = segment_entries[segment((1.0 + distance) as f32)] as usize;
            while distance >= boundaries[entry] {
                entry += 1;
            }
            entry as u16
        })
        .collect()
}

/// A layer tile's samples, as indices into a color table. Kept on the wasm
/// side because they are read again for every frame the tile appears in.
#[wasm_bindgen]
pub struct IndexedSamples {
    indices: Vec<u16>,
    entry_values: Vec<f32>,
    columns: usize,
}

#[wasm_bindgen]
impl IndexedSamples {
    /// Sorts samples into `size` table entries, plus a last one for samples
    /// inside the set. Escape values get entries that widen with the distance
    /// from the tile's lowest one: a few samples near the set can be far above
    /// the rest, and must not cost those their precision. Values already in
    /// 0..1 are spaced evenly. `coloring` is that of any frame the tile appears
    /// in; they differ only in what does not matter here.
    #[wasm_bindgen(constructor)]
    pub fn new(
        values: &[f32],
        columns: usize,
        coloring: JsValue,
    ) -> Result<IndexedSamples, JsValue> {
        let coloring: ColoringOptions = serde_wasm_bindgen::from_value(coloring)?;
        let is_normalized = coloring.distance_estimate || coloring.atom_domain;
        let repeats = coloring.color_density.max(1) as usize;
        let size = TABLE_SIZE.saturating_mul(repeats).min(MAX_TABLE_SIZE);
        Ok(Self::with_size(values, columns, is_normalized, size))
    }

    /// The linear-light color of every entry in a frame, for `average`.
    ///
    /// `distance_scale` is how much finer the tile's widest frame samples it
    /// than this one. Distance estimates are brightnesses, the tanh of the
    /// distance in displayed pixels, measured at the widest frame's zoom; this
    /// remeasures them at the frame's own, so that the boundary keeps its
    /// weight on screen.
    pub fn color_table(&self, coloring: JsValue, distance_scale: f64) -> Result<Vec<f32>, JsValue> {
        let coloring: ColoringOptions = serde_wasm_bindgen::from_value(coloring)?;
        if !coloring.distance_estimate {
            return Ok(linear_colors(&self.entry_values, &coloring));
        }
        let values: Vec<f32> = self
            .entry_values
            .iter()
            .map(|&value| rescale_brightness(value, distance_scale))
            .collect();
        Ok(linear_colors(&values, &coloring))
    }

    /// The same for a frame that shares its colors with the rest of the
    /// animation: `mapping` is from `steady_mapping`.
    pub fn steady_color_table(
        &self,
        coloring: JsValue,
        mapping: &[f64],
        strength: f64,
    ) -> Result<Vec<f32>, JsValue> {
        let coloring: ColoringOptions = serde_wasm_bindgen::from_value(coloring)?;
        let mapping = SteadyMapping::from_numbers(mapping).ok_or("invalid steady mapping")?;
        let (values, coloring) = mapping.color_frame(&self.entry_values, strength, &coloring);
        Ok(linear_colors(&values, &coloring))
    }

    /// The average color of every pixel in a piece of a frame, row by row, as
    /// RGBA bytes. The piece and the frame are in pixels. `left` and `top` are
    /// the tile's first samples, counted from the frame's center, and
    /// `density` is the samples per pixel, which may be fractional.
    pub fn average_piece(
        &self,
        table: &[f32],
        left: f64,
        top: f64,
        density: f64,
        x: f64,
        y: f64,
        width: usize,
        height: usize,
        frame_width: f64,
        frame_height: f64,
    ) -> Vec<u8> {
        let rows = self.indices.len() / self.columns;
        let across = AxisFilter::new(x, width, frame_width, density, left, self.columns);
        let down = AxisFilter::new(y, height, frame_height, density, top, rows);
        self.average(table, &across, &down)
    }
}

/// A distance estimate's brightness, the tanh of a distance in pixels, with the
/// distance `scale` times as many of them.
fn rescale_brightness(brightness: f32, scale: f64) -> f32 {
    if !brightness.is_finite() {
        return brightness;
    }
    let distance = f64::from(brightness).min(1.0).atanh();
    (distance * scale).tanh() as f32
}

/// The colors of escape values in linear light, where averaging matches how the
/// eye would blend them, as four floats each.
fn linear_colors(values: &[f32], coloring: &ColoringOptions) -> Vec<f32> {
    TO_LINEAR.with(|to_linear| {
        recolor_values(values, coloring)
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|&[red, green, blue, _]| {
                let linear = |byte: u8| to_linear[usize::from(byte)];
                [linear(red), linear(green), linear(blue), 0.0]
            })
            .collect()
    })
}

impl IndexedSamples {
    fn with_size(
        values: &[f32],
        columns: usize,
        is_normalized: bool,
        size: usize,
    ) -> IndexedSamples {
        assert!((2..=usize::from(u16::MAX)).contains(&size));
        let (mut lowest, mut highest) = (f32::INFINITY, f32::NEG_INFINITY);
        for &value in values.iter().filter(|value| value.is_finite()) {
            lowest = lowest.min(value);
            highest = highest.max(value);
        }
        if lowest > highest {
            (lowest, highest) = (0.0, 0.0);
        }

        let last = (size - 1) as f64;
        let span = f64::from(highest) - f64::from(lowest);
        let log_span = span.ln_1p();
        let entry_values = (0..size)
            .map(|entry| {
                let along = entry as f64 / last;
                let distance = if is_normalized {
                    along * span
                } else {
                    (along * log_span).exp_m1()
                };
                (f64::from(lowest) + distance) as f32
            })
            .chain([f32::INFINITY])
            .collect();

        let indices = if is_normalized {
            let scale = if span > 0.0 { last / span } else { 0.0 };
            values
                .iter()
                .map(|&value| {
                    if value.is_finite() {
                        ((f64::from(value) - f64::from(lowest)) * scale + 0.5) as u16
                    } else {
                        size as u16
                    }
                })
                .collect()
        } else {
            index_logarithmically(values, lowest, log_span, size)
        };
        IndexedSamples {
            indices,
            entry_values,
            columns,
        }
    }

    fn average(&self, table: &[f32], across: &AxisFilter, down: &AxisFilter) -> Vec<u8> {
        let (table, _): (&[Color], _) = table.as_chunks();
        let width = across.starts.len();

        // Each sample row is averaged across once, then shared by the (at most
        // two) output rows it overlaps.
        let mut slots = vec![(usize::MAX, vec![[0.0; 4]; width]); down.taps];
        let mut output = Vec::with_capacity(width * down.starts.len() * 4);
        let mut pixels: Vec<Color> = vec![[0.0; 4]; width];
        FROM_LINEAR.with(|from_linear| {
            let from_linear: &[u8; FROM_LINEAR_STEPS + 1] =
                from_linear.as_slice().try_into().expect("the table's size");
            let byte = |linear: f32| {
                let step = (linear * FROM_LINEAR_STEPS as f32 + 0.5) as usize;
                from_linear[step.min(FROM_LINEAR_STEPS)]
            };
            for (start, weights) in down.pixels() {
                pixels.fill([0.0; 4]);
                for (row, &weight) in (start..).zip(weights) {
                    if weight == 0.0 {
                        continue;
                    }
                    let (slot_row, sums) = &mut slots[row % down.taps];
                    if *slot_row != row {
                        *slot_row = row;
                        let samples = &self.indices[row * self.columns..][..self.columns];
                        average_row(samples, table, across, sums);
                    }
                    for (pixel, sum) in pixels.iter_mut().zip(sums.iter()) {
                        add_scaled(pixel, sum, weight);
                    }
                }
                output.extend(
                    pixels.iter().flat_map(|&[red, green, blue, _]| {
                        [byte(red), byte(green), byte(blue), 255]
                    }),
                );
            }
        });
        output
    }
}

#[cfg(test)]
mod tests {
    use super::{rescale_brightness, AxisFilter, IndexedSamples};

    /// Samples that are already table indices.
    fn indexed(indices: Vec<u16>, columns: usize) -> IndexedSamples {
        IndexedSamples {
            indices,
            entry_values: Vec::new(),
            columns,
        }
    }

    #[test]
    fn rescales_distances() {
        let near = |a: f32, b: f64| (f64::from(a) - b).abs() < 1e-6;
        assert!(near(
            rescale_brightness(0.5f64.tanh() as f32, 3.0),
            1.5f64.tanh()
        ));
        assert_eq!(rescale_brightness(0.0, 3.0), 0.0);
        // Far from the set the brightness has saturated.
        assert_eq!(rescale_brightness(1.0, 3.0), 1.0);
        assert_eq!(rescale_brightness(f32::INFINITY, 3.0), f32::INFINITY);
    }

    #[test]
    fn places_pixels_in_a_tile_inside_the_frame() {
        // A 10-pixel frame at 2.5 samples a pixel runs from sample -12.5. The
        // tile starts at sample -3, so pixel 4, from -2.5 to 0, starts half a
        // sample into it.
        let filter = AxisFilter::new(4.0, 2, 10.0, 2.5, -3.0, 8);
        assert_eq!(filter.starts, [0, 3]);
        assert_eq!(filter.weights, [0.2, 0.4, 0.4, 0.0, 0.4, 0.4, 0.2, 0.0]);
    }

    #[test]
    fn indexes_like_a_logarithm_per_sample() {
        for (span, size) in [(950.0, 4096), (30.0, 4096), (1e6, 4096), (950.0, 32768)] {
            let mut values: Vec<f32> = (0..20_000)
                .map(|i| 20.0 + span * (i as f32 / 19_999.0).powi(4))
                .collect();
            values[7] = f32::INFINITY;
            let samples = IndexedSamples::with_size(&values, values.len(), false, size);

            let last = (size - 1) as f64;
            let highest = f64::from(values[19_999]);
            let scale = last / (highest - 20.0).ln_1p();
            for (&value, &index) in values.iter().zip(&samples.indices) {
                let exact = if value.is_finite() {
                    (f64::from(value) - 20.0).ln_1p() * scale
                } else {
                    size as f64
                };
                assert!((exact - f64::from(index)).abs() < 0.5 + 1e-6);
            }
            let entries = &samples.entry_values;
            assert_eq!(entries.len(), size + 1);
            assert_eq!(entries[0], 20.0);
            assert!((entries[size - 1] / values[19_999] - 1.0).abs() < 1e-6);
            assert_eq!(entries[size], f32::INFINITY);
        }
    }

    #[test]
    fn indexes_flat_and_normalized_samples() {
        let inf = f32::INFINITY;
        let indices = |values: &[f32], is_normalized| {
            IndexedSamples::with_size(values, values.len(), is_normalized, 11).indices
        };
        assert_eq!(indices(&[inf, inf], false), [11, 11]);
        assert_eq!(indices(&[5.0, inf, 5.0], false), [0, 11, 0]);
        assert_eq!(indices(&[0.0, 0.52, 1.0, inf], true), [0, 5, 10, 11]);
    }

    fn filter(starts: &[usize], weights: &[f32]) -> AxisFilter {
        AxisFilter {
            starts: starts.to_vec(),
            weights: weights.to_vec(),
            taps: weights.len() / starts.len(),
        }
    }

    #[test]
    fn filters_weigh_samples_by_overlap() {
        // 2.5 samples per pixel, over a 4-pixel frame and its 10 samples.
        let axis = AxisFilter::new(0.0, 4, 4.0, 2.5, -5.0, 10);
        assert_eq!(axis.starts, [0, 2, 5, 6]);
        let expected = [
            [0.4, 0.4, 0.2, 0.0],
            [0.2, 0.4, 0.4, 0.0],
            [0.4, 0.4, 0.2, 0.0],
            [0.0, 0.2, 0.4, 0.4],
        ];
        for (weight, expected) in axis.weights.iter().zip(expected.as_flattened()) {
            assert!((weight - expected).abs() < 1e-6);
        }
    }

    fn to_byte(linear: f32) -> u8 {
        let encoded = if linear <= 0.003_130_8 {
            linear * 12.92
        } else {
            1.055 * linear.powf(1.0 / 2.4) - 0.055
        };
        (encoded * 255.0).round() as u8
    }

    /// Entry `i` of `size` has red `i`, green half of that and no blue, scaled
    /// to 0..1.
    fn table(size: usize) -> Vec<f32> {
        (0..size)
            .map(|i| i as f32 / (size - 1) as f32)
            .flat_map(|red| [red, red / 2.0, 0.0, 0.0])
            .collect()
    }

    #[test]
    fn averages_whole_samples() {
        // 4x2 samples into 2x1 pixels.
        let samples = indexed(vec![0, 1, 2, 3, 4, 5, 6, 7], 4);
        let average = samples.average(
            &table(8),
            &filter(&[0, 2], &[0.5; 4]),
            &filter(&[0], &[0.5; 2]),
        );
        let pixel = |entry: f32| [to_byte(entry / 7.0), to_byte(entry / 14.0), 0, 255];
        assert_eq!(average, [pixel(2.5), pixel(4.5)].concat());
    }

    #[test]
    fn converts_the_extremes_to_bytes() {
        let samples = indexed(vec![0, 1], 2);
        // Rounding can leave a sum just above 1.
        let colors = [0.0, 0.0, 0.0, 0.0, 1.0, 1.0001, 1.0, 0.0];
        let average = samples.average(&colors, &filter(&[0, 1], &[1.0; 2]), &filter(&[0], &[1.0]));
        assert_eq!(average, [0, 0, 0, 255, 255, 255, 255, 255]);
    }

    #[test]
    fn matches_a_direct_weighted_sum() {
        // Fractional weights and an odd number of taps, with sample rows
        // shared between output rows.
        let (columns, rows) = (10, 6);
        let indices: Vec<u16> = (0..columns * rows).map(|i| (i * 7 % 13) as u16).collect();
        let across_starts = [0, 2, 5];
        let across = [
            0.2, 0.2, 0.2, 0.2, 0.2, 0.1, 0.2, 0.3, 0.2, 0.2, 0.1, 0.3, 0.3, 0.3, 0.0,
        ];
        let down_starts = [0, 2, 3];
        let down = [0.5, 0.25, 0.25, 0.25, 0.5, 0.25, 0.6, 0.4, 0.0];
        let average = indexed(indices.clone(), columns).average(
            &table(13),
            &filter(&across_starts, &across),
            &filter(&down_starts, &down),
        );
        for y in 0..3 {
            for x in 0..3 {
                let mut expected = 0.0;
                for j in 0..3 {
                    for i in 0..5 {
                        let row = down_starts[y] + j;
                        let column = across_starts[x] + i;
                        expected += down[y * 3 + j]
                            * across[x * 5 + i]
                            * f32::from(indices[row * columns + column]);
                    }
                }
                assert_eq!(average[(y * 3 + x) * 4], to_byte(expected / 12.0));
            }
        }
    }
}
