//! Exact conversions between decimal strings, f64s and whole numbers of units
//! of `2^-bits`, and fast fixed-point arithmetic on the latter, for orbits that
//! f64 loses track of.

use std::ops::{Add, Mul, Neg, Sub};

use dashu::base::{Abs, Signed, UnsignedAbs};
use dashu::integer::{IBig, UBig};

/// Most decimal places (or trailing zeros) a coordinate may have. Each costs
/// memory, and a view that deep could not be rendered anyway.
const MAX_DECIMAL_SCALE: i64 = 10_000;

/// A decimal string as `digits * 10^-scale`, exactly.
pub fn parse_decimal_parts(text: &str) -> Result<(IBig, i64), String> {
    let invalid = || format!("invalid coordinate: {text}");
    let text = text.trim();
    let (mantissa, exponent) = match text.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i64>().map_err(|_| invalid())?),
        None => (text, 0),
    };
    let (sign, mantissa) = match mantissa.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, mantissa.strip_prefix('+').unwrap_or(mantissa)),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{whole}{fraction}");
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    let digits: IBig = digits.parse().map_err(|_| invalid())?;
    let scale = (fraction.len() as i64)
        .checked_sub(exponent)
        .ok_or_else(invalid)?;
    Ok((digits * IBig::from(sign), scale))
}

/// A finite f64 as `mantissa * 2^exponent`, exactly.
pub fn f64_parts(x: f64) -> (i64, i64) {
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

pub fn power_of_ten(exponent: i64) -> UBig {
    UBig::from(10u8).pow(exponent as usize)
}

/// A decimal string in units of `2^-bits`, rounded toward zero.
pub fn from_decimal(text: &str, bits: usize) -> Result<IBig, String> {
    let (digits, scale) = parse_decimal_parts(text)?;
    if scale.abs() > MAX_DECIMAL_SCALE {
        return Err(format!("coordinate out of range: {text}"));
    }
    let is_negative = digits.is_negative();
    let magnitude = digits.unsigned_abs();
    let units = if scale >= 0 {
        (magnitude << bits) / power_of_ten(scale)
    } else {
        (magnitude * power_of_ten(-scale)) << bits
    };
    Ok(if is_negative {
        -IBig::from(units)
    } else {
        units.into()
    })
}

/// `x * 2^exponent` in units of `2^-bits`, rounded down.
pub fn from_f64(x: f64, exponent: i64, bits: usize) -> IBig {
    let (mantissa, own_exponent) = f64_parts(x);
    shift(IBig::from(mantissa), own_exponent + exponent + bits as i64)
}

/// `value * 2^by`, rounded down.
fn shift(value: IBig, by: i64) -> IBig {
    if by >= 0 {
        value << by as usize
    } else {
        value >> by.unsigned_abs() as usize
    }
}

/// The nearest f64 to `numerator / denominator * 2^exponent`.
pub fn ratio_to_f64(numerator: &IBig, denominator: &UBig, exponent: i64) -> f64 {
    use dashu::base::BitTest;
    if *numerator == IBig::ZERO {
        return 0.0;
    }
    let magnitude = numerator.abs().unsigned_abs();
    // A quotient of 62 or 63 bits, whose last bit also stands for everything
    // below it, rounds as the exact value would.
    let shift = 62 - (magnitude.bit_len() as i64 - denominator.bit_len() as i64);
    let (scaled, divisor) = if shift >= 0 {
        (magnitude << shift as usize, denominator.clone())
    } else {
        (magnitude, denominator << shift.unsigned_abs() as usize)
    };
    let quotient = &scaled / &divisor;
    let is_exact = &quotient * &divisor == scaled;
    let top = u64::try_from(&quotient).expect("at most 63 bits") | u64::from(!is_exact);
    let value = crate::float_exp::ldexp(top as f64, exponent - shift);
    if numerator.is_negative() {
        -value
    } else {
        value
    }
}

/// A signed fixed-point number with `32 * (N - 2)` fraction bits, of magnitude
/// below 2^63. Much faster than `IBig` at these sizes: nothing is allocated.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Fixed<const N: usize> {
    /// Two's complement, least significant first.
    limbs: [u32; N],
}

impl<const N: usize> Fixed<N> {
    const FRACTION_LIMBS: usize = N - 2;
    pub const BITS: usize = 32 * Self::FRACTION_LIMBS;
    pub const ZERO: Self = Fixed { limbs: [0; N] };

    /// A value in units of `2^-BITS`, if it fits. Leaves room for a few
    /// additions.
    pub fn from_units(units: &IBig) -> Option<Self> {
        use dashu::base::BitTest;
        let magnitude = units.unsigned_abs();
        if magnitude.bit_len() > Self::BITS + 48 {
            return None;
        }
        let mut limbs = [0; N];
        for (limb, bytes) in limbs.iter_mut().zip(magnitude.to_le_bytes().chunks(4)) {
            let mut word = [0; 4];
            word[..bytes.len()].copy_from_slice(bytes);
            *limb = u32::from_le_bytes(word);
        }
        let magnitude = Fixed { limbs };
        Some(if units.is_negative() {
            -magnitude
        } else {
            magnitude
        })
    }

    fn is_negative(&self) -> bool {
        self.limbs[N - 1] >> 31 == 1
    }

    fn magnitude(self) -> Self {
        if self.is_negative() {
            -self
        } else {
            self
        }
    }

    pub fn double(self) -> Self {
        self + self
    }

    /// The nearest f64.
    pub fn to_f64(self) -> f64 {
        let limbs = self.magnitude().limbs;
        let Some(top) = limbs.iter().rposition(|&limb| limb != 0) else {
            return 0.0;
        };
        let limb = |below: usize| top.checked_sub(below).map_or(0, |index| limbs[index]);
        let zeros = limb(0).leading_zeros();
        let high = u64::from(limb(0)) << 32 | u64::from(limb(1));
        let low = u64::from(limb(2)) << 32 | u64::from(limb(3));
        let mut leading = high << zeros;
        if zeros > 0 {
            leading |= low >> (64 - zeros);
        }
        // The last of these 64 bits also stands for everything below them, so
        // that the conversion rounds as the exact value would.
        let has_rest = low << zeros != 0 || limbs[..top.saturating_sub(3)].iter().any(|&l| l != 0);
        let exponent = 32 * (top as i64 - 1) - i64::from(zeros) - Self::BITS as i64;
        let value = crate::float_exp::ldexp((leading | u64::from(has_rest)) as f64, exponent);
        if self.is_negative() {
            -value
        } else {
            value
        }
    }
}

impl<const N: usize> Neg for Fixed<N> {
    type Output = Self;

    fn neg(self) -> Self {
        let mut carry = true;
        Fixed {
            limbs: self.limbs.map(|limb| {
                let (limb, overflowed) = (!limb).overflowing_add(u32::from(carry));
                carry = overflowed;
                limb
            }),
        }
    }
}

impl<const N: usize> Add for Fixed<N> {
    type Output = Self;

    fn add(self, other: Self) -> Self {
        let mut limbs = [0; N];
        let mut carry = 0;
        for ((limb, a), b) in limbs.iter_mut().zip(self.limbs).zip(other.limbs) {
            let sum = u64::from(a) + u64::from(b) + carry;
            *limb = sum as u32;
            carry = sum >> 32;
        }
        Fixed { limbs }
    }
}

impl<const N: usize> Sub for Fixed<N> {
    type Output = Self;

    fn sub(self, other: Self) -> Self {
        self + -other
    }
}

/// Rounds down.
impl<const N: usize> Mul for Fixed<N> {
    type Output = Self;

    #[inline(always)]
    fn mul(self, other: Self) -> Self {
        let (a, b) = (self.magnitude().limbs, other.magnitude().limbs);
        // Twice as long as either; the first `FRACTION_LIMBS` are cut off.
        let mut product = [[0u32; N]; 2];
        let product = product.as_flattened_mut();
        for (shift, &b) in b.iter().enumerate() {
            let mut carry = 0;
            for (limb, &a) in product[shift..shift + N].iter_mut().zip(&a) {
                let sum = u64::from(a) * u64::from(b) + u64::from(*limb) + carry;
                *limb = sum as u32;
                carry = sum >> 32;
            }
            product[shift + N] = carry as u32;
        }
        let (rest, kept) = product.split_at(Self::FRACTION_LIMBS);
        let mut limbs = [0; N];
        limbs.copy_from_slice(&kept[..N]);
        let magnitude = Fixed { limbs };
        if self.is_negative() == other.is_negative() {
            return magnitude;
        }
        if rest.iter().all(|&limb| limb == 0) {
            -magnitude
        } else {
            // -magnitude - 1
            Fixed {
                limbs: limbs.map(|limb| !limb),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_decimals() {
        let parts = |text| parse_decimal_parts(text).unwrap();
        assert_eq!(parts("-0.25"), (IBig::from(-25), 2));
        assert_eq!(parts("+1.5e-3"), (IBig::from(15), 4));
        assert_eq!(parts(" 2E2 "), (IBig::from(2), -2));
        for text in [
            "",
            ".",
            "-",
            "1.2.3",
            "1e",
            "0x1",
            "NaN",
            "1e99999999999999999999",
        ] {
            assert!(parse_decimal_parts(text).is_err(), "{text}");
        }
    }

    #[test]
    fn converts_to_fixed_point_and_back() {
        for text in [
            "-1.75",
            "0.1",
            "-0.743643887037158704752191506114774",
            "3e-5",
        ] {
            let value = Fixed::<10>::from_units(&from_decimal(text, 256).unwrap()).unwrap();
            assert_eq!(value.to_f64(), text.parse::<f64>().unwrap());
        }
        assert_eq!(from_decimal("-0.3", 2).unwrap(), IBig::from(-1));
        assert_eq!(from_f64(-0.75, -1, 2), IBig::from(-2));
        assert!(from_decimal("1e-20000", 128).is_err());
    }

    #[test]
    fn rounds_to_the_nearest_f64() {
        let ratio = |a: i64, b: u64| ratio_to_f64(&IBig::from(a), &UBig::from(b), 0);
        for (a, b) in [
            (1, 3),
            (-2, 7),
            (i64::MAX, 3),
            (1, u64::MAX),
            (9_007_199_254_740_993, 1),
        ] {
            assert_eq!(ratio(a, b), a as f64 / b as f64);
        }
        // Just above halfway between two f64s.
        let above_half = (IBig::ONE << 200) + (IBig::ONE << 147) + IBig::ONE;
        assert_eq!(
            ratio_to_f64(&above_half, &UBig::ONE, -200),
            1.0 + f64::EPSILON
        );
    }

    #[test]
    fn fixed_arithmetic_matches_big_integers() {
        // A xorshift sequence, at every magnitude that occurs.
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut random = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let mut units = || {
            let wide = (0..3).fold(IBig::ZERO, |wide, _| (wide << 64) + IBig::from(random()));
            let value = wide >> (52 + random() as usize % 140);
            if random() % 2 == 0 {
                value
            } else {
                -value
            }
        };
        let fixed = |units: &IBig| Fixed::<6>::from_units(units).unwrap();
        for _ in 0..20_000 {
            let (a, b) = (units(), units());
            // Products above 2^48 would not fit `from_units`.
            let (a, b) = (a >> 8, b >> 8);
            assert_eq!(fixed(&a) + fixed(&b), fixed(&(&a + &b)));
            assert_eq!(fixed(&a) - fixed(&b), fixed(&(&a - &b)));
            assert_eq!(fixed(&a) * fixed(&b), fixed(&((&a * &b) >> 128)));
            assert_eq!(fixed(&a).to_f64(), ratio_to_f64(&a, &UBig::ONE, -128));
        }
        assert!(Fixed::<6>::from_units(&(IBig::ONE << 180)).is_none());
    }
}
