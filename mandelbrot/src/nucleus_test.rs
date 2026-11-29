use super::*;
use crate::perturbation::parse_decimal;
use dashu::integer::IBig;

fn search(re: &str, im: &str, max_distance_log2: f64, pixel_spacing_log2: f64) -> NucleusSearch {
    let precision = precision_bits_for_pixel(pixel_spacing_log2);
    NucleusSearch {
        c_re: parse_decimal(re, precision).unwrap(),
        c_im: parse_decimal(im, precision).unwrap(),
        max_iterations: 2000,
        exponent: 2,
        max_distance_log2,
        pixel_spacing_log2,
    }
}

fn as_f64(nucleus: &Nucleus) -> (f64, f64) {
    (nucleus.re.to_f64().value(), nucleus.im.to_f64().value())
}

fn assert_close(nucleus: &Nucleus, re: f64, im: f64, period: u32) {
    let (found_re, found_im) = as_f64(nucleus);
    assert_eq!(nucleus.period, period, "period at ({found_re}, {found_im})");
    assert!(
        (found_re - re).abs() < 1e-12 && (found_im - im).abs() < 1e-12,
        "expected ({re}, {im}), found ({found_re}, {found_im})"
    );
}

const PERIOD_3_MINIBROT: f64 = -1.754_877_666_246_693;
const PERIOD_3_BULB: (f64, f64) = (-0.122_561_166_876_653_6, 0.744_861_766_619_744_2);

#[test]
fn finds_period_3_minibrot_from_its_cardioid() {
    let found = find_nucleus(&search("-1.75", "0.003", 0.0, -12.0)).unwrap();
    assert_close(&found, PERIOD_3_MINIBROT, 0.0, 3);
}

#[test]
fn finds_period_3_minibrot_from_outside_it() {
    // Just above the minibrot's cardioid, in its atom domain but outside
    // the set.
    let found = find_nucleus(&search("-1.752", "0.012", 0.0, -12.0)).unwrap();
    assert_close(&found, PERIOD_3_MINIBROT, 0.0, 3);
}

#[test]
fn climbs_from_a_bulb_to_its_cardioid_when_on_screen() {
    let found = find_nucleus(&search("-1.02", "0.05", 2.0, -10.0)).unwrap();
    assert_close(&found, 0.0, 0.0, 1);

    let found = find_nucleus(&search("-0.1", "0.72", 2.0, -10.0)).unwrap();
    assert_close(&found, 0.0, 0.0, 1);
}

#[test]
fn stays_on_a_bulb_whose_parent_is_off_screen() {
    let found = find_nucleus(&search("-1.02", "0.05", -2.0, -14.0)).unwrap();
    assert_close(&found, -1.0, 0.0, 2);

    let found = find_nucleus(&search("-0.1", "0.72", -2.0, -14.0)).unwrap();
    assert_close(&found, PERIOD_3_BULB.0, PERIOD_3_BULB.1, 3);
}

#[test]
fn rejects_a_nucleus_beyond_the_view() {
    // The period-3 minibrot is ~0.005 away; the view only reaches 2^-12.
    assert!(find_nucleus(&search("-1.75", "0.003", -12.0, -24.0)).is_none());
}

#[test]
fn shape_estimate_tells_cardioids_from_disks() {
    let point = |re: f64, im: f64| -> (BigFloat, BigFloat) {
        (
            parse_decimal(&re.to_string(), 128).unwrap(),
            parse_decimal(&im.to_string(), 128).unwrap(),
        )
    };
    assert!(is_cardioid(&point(0.0, 0.0), 1));
    assert!(is_cardioid(&point(PERIOD_3_MINIBROT, 0.0), 3));
    assert!(!is_cardioid(&point(-1.0, 0.0), 2));
    assert!(!is_cardioid(&point(PERIOD_3_BULB.0, PERIOD_3_BULB.1), 3));
    assert!(is_cardioid(&point(-1.940_799_806_529_485, 0.0), 4));
    assert!(!is_cardioid(&point(-1.310_702_641_336_833, 0.0), 4));
}

#[test]
fn handles_multibrots() {
    // z^3 + c has period-2 nuclei where c^3 + c = 0, i.e. c = ±i.
    let mut query = search("0.02", "1.01", 0.0, -12.0);
    query.exponent = 3;
    let found = find_nucleus(&query).unwrap();
    assert_close(&found, 0.0, 1.0, 2);
}

#[test]
fn locates_a_minibrot_far_below_f64_precision() {
    // Click 2^-300 off a period-3 nucleus at a depth where one pixel is
    // 2^-310: far beyond f64, so the result is only right if the whole
    // search runs in arbitrary precision.
    let pixel_log2 = -310.0;
    let precision = precision_bits_for_pixel(pixel_log2);
    // The reference nucleus, refined to full working precision first (a
    // decimal literal would only pin it to ~110 bits).
    let start = (
        parse_decimal("-1.7548776662466927", precision).unwrap(),
        parse_decimal("0", precision).unwrap(),
    );
    let (base, _) = newton_nucleus(&start, 3, 2, pixel_log2 - 40.0, precision).unwrap();
    let offset = BigFloat::from_parts(IBig::from(3), -300);
    let query = NucleusSearch {
        c_re: base.clone() + offset.clone(),
        c_im: offset,
        max_iterations: 5000,
        exponent: 2,
        max_distance_log2: -290.0,
        pixel_spacing_log2: pixel_log2,
    };
    let found = find_nucleus(&query).unwrap();
    assert_eq!(found.period, 3);
    let error = (&found.re - &base, found.im.clone());
    let error_magnitude = |value: &BigFloat| {
        let (mantissa, exponent) = (value.repr().significand().clone(), value.repr().exponent());
        mantissa == IBig::ZERO || (mantissa.unsigned_abs().bit_len() as isize + exponent) < -320
    };
    assert!(error_magnitude(&error.0) && error_magnitude(&error.1));

    // The residual z_3 at the result must be far below a pixel.
    let (z, _) = orbit_and_derivative(&(found.re.clone(), found.im.clone()), 3, 2).unwrap();
    let magnitude = |value: &BigFloat| value.to_f64().value().abs();
    assert!(magnitude(&z.0) < 1e-95 && magnitude(&z.1) < 1e-95);
    let printed = to_decimal_string(&found.re);
    assert!(
        printed.starts_with("-1.7548776662466927600495088963585"),
        "{printed}"
    );
}

#[test]
fn finds_a_high_period_minibrot_in_the_seahorse_valley() {
    // A popular deep-zoom target sits ~2^-107 from a period-8007 minibrot
    // about 2^-106 across: a realistic high-period search well past f64.
    let mut query = search(
        "-0.743643887037158704752191506114774",
        "0.131825904205311970493132056385139",
        -100.0,
        -112.0,
    );
    query.max_iterations = 20000;
    let found = find_nucleus(&query).unwrap();
    assert_eq!(found.period, 8007);
    assert!(to_decimal_string(&found.re)
        .starts_with("-0.74364388703715870475219150611477977821525620794"));
    assert!(to_decimal_string(&found.im)
        .starts_with("0.13182590420531197049313205638514067897295227932"));
    assert!(is_cardioid(
        &(found.re.clone(), found.im.clone()),
        found.period
    ));
}

#[test]
fn frames_minibrots_like_the_default_view_frames_the_whole_set() {
    // The main cardioid has size exactly 1, so it frames at exactly -0.5,
    // the default view's center.
    let found = find_nucleus(&search("-0.2", "0.1", 2.0, -10.0)).unwrap();
    let (re, im) = view_center(&found, 2);
    assert_eq!(to_decimal_string(&re), "-0.5");
    assert!(
        im.repr().significand() == &IBig::ZERO,
        "{}",
        to_decimal_string(&im)
    );

    // The period-3 minibrot is an upright copy ~0.019 across: its frame
    // center is half its size to the left of its nucleus, and its cusp
    // (the main set's 0.25) lands near the true cusp at -1.75.
    let found = find_nucleus(&search("-1.75", "0.003", 0.0, -12.0)).unwrap();
    let size = size_estimate(&(found.re.clone(), found.im.clone()), 3);
    let (size_re, size_im) = (
        size.re * 2f64.powi(size.exp as i32),
        size.im * 2f64.powi(size.exp as i32),
    );
    assert!(
        (0.018..0.02).contains(&size_re) && size_im.abs() < 1e-12,
        "{size_re} {size_im}"
    );
    assert!((PERIOD_3_MINIBROT + 0.25 * size_re + 1.75).abs() < 5e-4);
    let (re, im) = view_center(&found, 2);
    let (re, im) = (re.to_f64().value(), im.to_f64().value());
    assert!(
        (re - (PERIOD_3_MINIBROT - 0.5 * size_re)).abs() < 1e-15 && im.abs() < 1e-15,
        "{re} {im}"
    );
}

#[test]
fn centers_bulbs_and_multibrots_on_their_nucleus() {
    let found = find_nucleus(&search("-1.02", "0.05", -2.0, -14.0)).unwrap();
    let (re, im) = view_center(&found, 2);
    assert_eq!((re.to_f64().value(), im.to_f64().value()), (-1.0, 0.0));

    let mut query = search("0.02", "1.01", 0.0, -12.0);
    query.exponent = 3;
    let found = find_nucleus(&query).unwrap();
    let (re, _) = view_center(&found, 3);
    assert_eq!(to_decimal_string(&re), to_decimal_string(&found.re));
}
