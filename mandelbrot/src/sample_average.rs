//! Turns a zoom animation's samples into indices into a color table, and
//! averages them down to output pixels: the loops of
//! `client/js/layerTile.ts` that visit every sample, the second one once per
//! video frame the sample appears in.

use wasm_bindgen::prelude::*;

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
struct AxisFilter<'a> {
    starts: &'a [u32],
    weights: &'a [f32],
    taps: usize,
}

impl<'a> AxisFilter<'a> {
    fn new(starts: &'a [u32], weights: &'a [f32]) -> Self {
        let taps = weights.len() / starts.len().max(1);
        assert_eq!(weights.len(), starts.len() * taps);
        AxisFilter {
            starts,
            weights,
            taps,
        }
    }

    fn pixels(&self) -> impl Iterator<Item = (usize, &'a [f32])> + '_ {
        self.starts
            .iter()
            .zip(self.weights.chunks_exact(self.taps.max(1)))
            .map(|(&start, weights)| (start as usize, weights))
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
    /// 0..1 (`is_normalized`) are spaced evenly.
    #[wasm_bindgen(constructor)]
    pub fn new(values: &[f32], columns: usize, is_normalized: bool, size: usize) -> IndexedSamples {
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

    /// The value each table entry stands for.
    pub fn entry_values(&self) -> Vec<f32> {
        self.entry_values.clone()
    }

    /// The average color of every output pixel, row by row, as RGBA bytes.
    /// `table` holds a linear-light color for every entry, as four floats. Each
    /// axis has a first sample per output pixel and an equal number of weights
    /// for each.
    pub fn average(
        &self,
        table: &[f32],
        across_starts: &[u32],
        across_weights: &[f32],
        down_starts: &[u32],
        down_weights: &[f32],
    ) -> Vec<u8> {
        let (table, _): (&[Color], _) = table.as_chunks();
        let across = AxisFilter::new(across_starts, across_weights);
        let down = AxisFilter::new(down_starts, down_weights);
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
                        average_row(samples, table, &across, sums);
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
    use super::IndexedSamples;

    /// Samples that are already table indices.
    fn indexed(indices: Vec<u16>, columns: usize) -> IndexedSamples {
        IndexedSamples {
            indices,
            entry_values: Vec::new(),
            columns,
        }
    }

    #[test]
    fn indexes_like_a_logarithm_per_sample() {
        for (span, size) in [(950.0, 4096), (30.0, 4096), (1e6, 4096), (950.0, 32768)] {
            let mut values: Vec<f32> = (0..20_000)
                .map(|i| 20.0 + span * (i as f32 / 19_999.0).powi(4))
                .collect();
            values[7] = f32::INFINITY;
            let samples = IndexedSamples::new(&values, values.len(), false, size);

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
            let entries = samples.entry_values();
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
            IndexedSamples::new(values, values.len(), is_normalized, 11).indices
        };
        assert_eq!(indices(&[inf, inf], false), [11, 11]);
        assert_eq!(indices(&[5.0, inf, 5.0], false), [0, 11, 0]);
        assert_eq!(indices(&[0.0, 0.52, 1.0, inf], true), [0, 5, 10, 11]);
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
        let average = samples.average(&table(8), &[0, 2], &[0.5; 4], &[0], &[0.5; 2]);
        let pixel = |entry: f32| [to_byte(entry / 7.0), to_byte(entry / 14.0), 0, 255];
        assert_eq!(average, [pixel(2.5), pixel(4.5)].concat());
    }

    #[test]
    fn converts_the_extremes_to_bytes() {
        let samples = indexed(vec![0, 1], 2);
        // Rounding can leave a sum just above 1.
        let colors = [0.0, 0.0, 0.0, 0.0, 1.0, 1.0001, 1.0, 0.0];
        let average = samples.average(&colors, &[0, 1], &[1.0; 2], &[0], &[1.0]);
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
            &across_starts,
            &across,
            &down_starts,
            &down,
        );
        for y in 0..3 {
            for x in 0..3 {
                let mut expected = 0.0;
                for j in 0..3 {
                    for i in 0..5 {
                        let row = down_starts[y] as usize + j;
                        let column = across_starts[x] as usize + i;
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
