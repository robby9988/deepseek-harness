use std::time::{Duration, Instant};

use crate::burst::BurstConfig;
use crate::capture::*;
use crate::som::{DARK_BGRA, SomBadge, SomTheme, WHITE_BGRA};

fn options() -> CaptureOptions {
    CaptureOptions {
        window_handle: "0x123".to_owned(),
        process_id: 42.0,
        region: None,
        max_frame_pixels: 16_000_000.0,
        max_image_pixels: 8_000_000.0,
        max_dimension: 8_192.0,
        max_image_bytes: 4_000_000.0,
        timeout_ms: 5_000.0,
        mask_rects: None,
        som_badges: None,
        som_theme: None,
        som_max_badges: None,
    }
}

fn rejected<T>(result: CaptureResult<T>, code: &str) {
    let Err(error) = result else {
        panic!("Expected CAPTURE_{code}");
    };
    assert_eq!(error.code, format!("CAPTURE_{code}"));
    assert!(!error.message.is_empty());
}

#[test]
fn explicit_window_and_process_are_required_without_numeric_pointer_rounding() {
    let mut input = options();
    for invalid in [
        "",
        "0",
        "0x0",
        "0x",
        "-1",
        "+1",
        " 12",
        "12 ",
        "1e3",
        "0X12",
        "0x10000000000000000",
        "18446744073709551616",
    ] {
        input.window_handle = invalid.to_owned();
        rejected(validate_options(&input), "INVALID_ARGUMENT");
    }
    input.window_handle = "123".to_owned();
    assert_eq!(validate_options(&input).unwrap().handle, 123);
    input.window_handle = "0xABC".to_owned();
    assert_eq!(validate_options(&input).unwrap().handle, 0xabc);
    for invalid in [
        0.0,
        -1.0,
        1.5,
        f64::NAN,
        f64::INFINITY,
        u32::MAX as f64 + 1.0,
    ] {
        input.process_id = invalid;
        rejected(validate_options(&input), "INVALID_ARGUMENT");
    }
    input.process_id = u32::MAX as f64;
    assert_eq!(validate_options(&input).unwrap().process_id, u32::MAX);
}

#[test]
fn numeric_budgets_reject_fractions_nonfinite_values_and_values_above_native_caps() {
    let setters: [(fn(&mut CaptureOptions, f64), u32); 5] = [
        (|value, number| value.max_dimension = number, MAX_DIMENSION),
        (|value, number| value.max_frame_pixels = number, MAX_PIXELS),
        (|value, number| value.max_image_pixels = number, MAX_PIXELS),
        (
            |value, number| value.max_image_bytes = number,
            MAX_IMAGE_BYTES,
        ),
        (|value, number| value.timeout_ms = number, MAX_TIMEOUT_MS),
    ];
    for (set, max) in setters {
        for invalid in [0.0, -1.0, 1.25, f64::NAN, f64::INFINITY, max as f64 + 1.0] {
            let mut input = options();
            set(&mut input, invalid);
            rejected(validate_options(&input), "INVALID_ARGUMENT");
        }
        for valid in [1.0, max as f64] {
            let mut input = options();
            set(&mut input, valid);
            assert!(validate_options(&input).is_ok());
        }
    }
}

#[test]
fn regions_require_complete_integer_pixels() {
    let setters: [(fn(&mut CaptureRegionInput, f64), bool); 4] = [
        (|region, value| region.left = value, true),
        (|region, value| region.top = value, true),
        (|region, value| region.width = value, false),
        (|region, value| region.height = value, false),
    ];
    for (set, permits_zero) in setters {
        for invalid in [-1.0, 0.5, f64::NAN, f64::INFINITY, i32::MAX as f64 + 1.0] {
            let mut input = options();
            let mut region = CaptureRegionInput {
                left: 0.0,
                top: 0.0,
                width: 1.0,
                height: 1.0,
            };
            set(&mut region, invalid);
            input.region = Some(region);
            rejected(validate_options(&input), "INVALID_ARGUMENT");
        }
        let mut input = options();
        let mut region = CaptureRegionInput {
            left: 0.0,
            top: 0.0,
            width: 1.0,
            height: 1.0,
        };
        set(&mut region, 0.0);
        input.region = Some(region);
        assert_eq!(validate_options(&input).is_ok(), permits_zero);
    }
}

#[test]
fn complete_frame_limits_apply_even_when_only_one_pixel_would_be_returned() {
    let mut input = options();
    input.region = Some(CaptureRegionInput {
        left: 0.0,
        top: 0.0,
        width: 1.0,
        height: 1.0,
    });
    input.max_frame_pixels = 100.0;
    let request = validate_options(&input).unwrap();
    assert_eq!(frame_size(10, 10, &request).unwrap(), (10, 10));
    rejected(frame_size(11, 10, &request), "RESULT_LIMIT");
    rejected(frame_size(0, 10, &request), "WINDOW_UNAVAILABLE");
    rejected(frame_size(10, -1, &request), "WINDOW_UNAVAILABLE");
    input.max_frame_pixels = MAX_PIXELS as f64;
    input.max_dimension = 10.0;
    let request = validate_options(&input).unwrap();
    rejected(frame_size(11, 1, &request), "RESULT_LIMIT");
    rejected(frame_size(i32::MAX, i32::MAX, &request), "RESULT_LIMIT");
}

#[test]
fn default_region_is_the_complete_frame_and_crops_are_never_clamped() {
    let mut request = validate_options(&options()).unwrap();
    assert_eq!(
        resolve_region(80, 60, &request).unwrap(),
        CaptureRegion {
            left: 0,
            top: 0,
            width: 80,
            height: 60
        }
    );
    request.region = Some(CaptureRegion {
        left: 79,
        top: 59,
        width: 1,
        height: 1,
    });
    assert_eq!(
        resolve_region(80, 60, &request).unwrap(),
        request.region.clone().unwrap()
    );
    request.region = Some(CaptureRegion {
        left: 79,
        top: 59,
        width: 2,
        height: 1,
    });
    rejected(resolve_region(80, 60, &request), "INVALID_ARGUMENT");
    request.region = Some(CaptureRegion {
        left: u32::MAX,
        top: 0,
        width: 1,
        height: 1,
    });
    rejected(resolve_region(80, 60, &request), "INVALID_ARGUMENT");
    request.region = Some(CaptureRegion {
        left: 0,
        top: u32::MAX,
        width: 1,
        height: 1,
    });
    rejected(resolve_region(80, 60, &request), "INVALID_ARGUMENT");
    request.region = None;
    request.max_image_pixels = 4_799;
    rejected(resolve_region(80, 60, &request), "RESULT_LIMIT");
    request.max_image_pixels = 4_800;
    assert!(resolve_region(80, 60, &request).is_ok());
}

#[test]
fn readback_uses_row_pitch_without_copying_driver_padding() {
    fn copy(source: &[u8], row_pitch: usize, width: u32, height: u32) -> CaptureResult<Vec<u8>> {
        copy_rows(row_pitch, width, height, |offset, stride| {
            source
                .get(offset..offset + stride)
                .ok_or_else(|| failure("OPERATION_FAILED", "The fixture row is incomplete."))
        })
    }
    let source = [
        1, 2, 3, 4, 5, 6, 7, 8, 0xee, 0xee, 0xee, 0xee, 9, 10, 11, 12, 13, 14, 15, 16,
    ];
    assert_eq!(mapped_span(12, 2, 2).unwrap(), source.len());
    assert_eq!(
        copy(&source, 12, 2, 2).unwrap(),
        (1..=16).collect::<Vec<_>>()
    );
    rejected(copy(&source[..19], 12, 2, 2), "OPERATION_FAILED");
    rejected(copy(&source, 7, 2, 2), "OPERATION_FAILED");
    rejected(
        copy_rows(4, 1, 1, |_, _| Ok(&[1, 2, 3])),
        "OPERATION_FAILED",
    );
    rejected(mapped_span(0, 0, 1), "OPERATION_FAILED");
    rejected(mapped_span(4, 1, 0), "OPERATION_FAILED");
    rejected(mapped_span(usize::MAX, 1, 2), "RESULT_LIMIT");
}

fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    [
        (payload.len() as u32).to_be_bytes().as_slice(),
        kind.as_slice(),
        payload,
        &[0, 0, 0, 0],
    ]
    .concat()
}

fn png() -> Vec<u8> {
    let mut header = [0; 13];
    header[..4].copy_from_slice(&2u32.to_be_bytes());
    header[4..8].copy_from_slice(&1u32.to_be_bytes());
    header[8] = 8;
    header[9] = 6;
    [
        b"\x89PNG\r\n\x1a\n".to_vec(),
        chunk(b"IHDR", &header),
        chunk(b"IDAT", &[1]),
        chunk(b"IEND", &[]),
    ]
    .concat()
}

#[test]
fn fixed_capacity_png_stream_returns_only_the_complete_encoded_image() {
    let mut bytes = png();
    let length = bytes.len();
    bytes.resize(length + 256, 0);
    assert_eq!(png_length(&bytes, 2, 1).unwrap(), length);
    rejected(png_length(&bytes, 1, 2), "OPERATION_FAILED");
    rejected(png_length(&bytes[..length - 1], 2, 1), "OPERATION_FAILED");
    rejected(png_length(&[], 2, 1), "OPERATION_FAILED");
    let mut corrupted = png();
    corrupted[33..37].copy_from_slice(&u32::MAX.to_be_bytes());
    rejected(png_length(&corrupted, 2, 1), "OPERATION_FAILED");
    let mut missing_data = png();
    missing_data.drain(33..46);
    rejected(png_length(&missing_data, 2, 1), "OPERATION_FAILED");
    let mut duplicate_header = png();
    duplicate_header.splice(33..33, duplicate_header[8..33].to_vec());
    rejected(png_length(&duplicate_header, 2, 1), "OPERATION_FAILED");
}

#[test]
fn deadline_rejects_the_exact_boundary_and_preserves_the_remaining_budget() {
    let now = Instant::now();
    let deadline = CaptureDeadline::new(now, 25);
    assert_eq!(deadline.remaining(now).unwrap(), Duration::from_millis(25));
    assert_eq!(
        deadline.remaining(now + Duration::from_millis(24)).unwrap(),
        Duration::from_millis(1)
    );
    rejected(
        deadline.remaining(now + Duration::from_millis(25)),
        "TIMEOUT",
    );
    rejected(deadline.remaining(now + Duration::from_secs(1)), "TIMEOUT");
}

fn region(left: f64, top: f64, width: f64, height: f64) -> CaptureRegionInput {
    CaptureRegionInput {
        left,
        top,
        width,
        height,
    }
}

fn badge(label: &str) -> SomBadgeInput {
    SomBadgeInput {
        left: 1.0,
        top: 2.0,
        width: 30.0,
        height: 12.0,
        label: label.to_owned(),
    }
}

#[test]
fn overlays_validate_rectangles_labels_theme_and_cap() {
    let overlays = validate_overlays(None, None, None, None).unwrap();
    assert_eq!(
        (overlays.masks.len(), overlays.badges.len(), overlays.theme, overlays.max_badges),
        (0, 0, SomTheme::Day, 40)
    );
    assert!(!overlays.has_masks());

    let mut input = options();
    input.mask_rects = Some(vec![region(0.0, 0.0, 1.0, 1.0), region(10.5, 0.0, 1.0, 1.0)]);
    rejected(validate_options(&input), "INVALID_ARGUMENT");
    for invalid in [region(-1.0, 0.0, 1.0, 1.0), region(0.0, 0.0, 0.0, 1.0), region(0.0, 0.0, 1.0, f64::NAN)] {
        input.mask_rects = Some(vec![invalid]);
        rejected(validate_options(&input), "INVALID_ARGUMENT");
    }
    input.mask_rects = Some(vec![region(0.0, 0.0, 1.0, 1.0); MAX_OVERLAYS as usize + 1]);
    rejected(validate_options(&input), "INVALID_ARGUMENT");
    input.mask_rects = Some(vec![region(0.0, 0.0, 1.0, 1.0); MAX_OVERLAYS as usize]);
    assert!(validate_options(&input).is_ok());

    for invalid in ["", "12345", "a b", "标签", "x;", "with\ttab"] {
        input.som_badges = Some(vec![badge(invalid)]);
        rejected(validate_options(&input), "INVALID_ARGUMENT");
    }
    for valid in ["1", "40", "v1", "+2m", "A/B", "50%"] {
        input.som_badges = Some(vec![badge(valid)]);
        let overlays = validate_options(&input).unwrap().overlays;
        assert_eq!(overlays.badges[0].label, valid);
    }
    input.som_theme = Some("dusk".to_owned());
    rejected(validate_options(&input), "INVALID_ARGUMENT");
    input.som_theme = Some("night".to_owned());
    assert_eq!(validate_options(&input).unwrap().overlays.theme, SomTheme::Night);
    for invalid in [-1.0, 257.0, 2.5, f64::NAN] {
        input.som_max_badges = Some(invalid);
        rejected(validate_options(&input), "INVALID_ARGUMENT");
    }
    input.som_max_badges = Some(256.0);
    assert_eq!(validate_options(&input).unwrap().overlays.max_badges, 256);
    input.som_max_badges = Some(0.0);
    assert_eq!(validate_options(&input).unwrap().overlays.max_badges, 0);
}

#[test]
fn overlays_crop_to_the_requested_region_and_paint_masks_before_badges() {
    let masks = |regions: &[(u32, u32, u32, u32)]| {
        regions
            .iter()
            .map(|(left, top, width, height)| CaptureRegion {
                left: *left,
                top: *top,
                width: *width,
                height: *height,
            })
            .collect()
    };
    let overlays = Overlays {
        masks: masks(&[(0, 0, 10, 10), (5, 5, 10, 10), (100, 100, 5, 5)]),
        badges: vec![
            SomBadge {
                rect: CaptureRegion { left: 12, top: 12, width: 4, height: 4 },
                label: "1".to_owned(),
            },
            SomBadge {
                rect: CaptureRegion { left: 0, top: 0, width: 2, height: 2 },
                label: "2".to_owned(),
            },
        ],
        theme: SomTheme::Night,
        max_badges: 40,
    };
    let region = CaptureRegion { left: 10, top: 10, width: 20, height: 20 };
    let shifted = overlays.shifted(&region);
    // The first mask only touches the crop edge, the second clips to its visible half, the third lies outside.
    assert_eq!(shifted.masks, masks(&[(0, 0, 5, 5)]));
    assert_eq!(shifted.badges.len(), 1);
    assert_eq!(shifted.badges[0].rect, CaptureRegion { left: 2, top: 2, width: 4, height: 4 });
    assert_eq!(shifted.theme, SomTheme::Night);

    let mut pixels = vec![0x7Fu8; 20 * 20 * 4];
    shifted.paint(&mut pixels, 20, 20);
    let pixel = |x: u32, y: u32| -> [u8; 4] {
        <[u8; 4]>::try_from(&pixels[((y * 20 + x) * 4) as usize..((y * 20 + x) * 4 + 4) as usize]).unwrap()
    };
    assert_eq!(pixel(0, 0), DARK_BGRA, "the clipped mask paints its visible half");
    assert_eq!(pixel(15, 15), [0x7F; 4], "pixels beyond the mask and badge stay untouched");
    assert_eq!(pixel(2, 2), WHITE_BGRA, "the badge border stays visible over the mask");
    assert_eq!(pixel(3, 3), SomTheme::Night.accent());
    assert_eq!(pixel(0, 15), [0x7F; 4], "the badge outside the crop is never drawn");
}

#[test]
fn burst_options_validate_timing_limits_and_the_previous_end_hash() {
    let mut input = BurstOptions {
        window_handle: "0x123".to_owned(),
        process_id: 42.0,
        max_observe_ms: 2_000.0,
        quiet_ms: 300.0,
        max_frame_pixels: 16_000_000.0,
        max_image_pixels: 8_000_000.0,
        max_dimension: 8_192.0,
        max_image_bytes: 4_000_000.0,
        prev_end_hash: None,
        min_keyframe_gap_ms: None,
        max_keyframes: None,
        min_dirty_ratio: None,
        max_aligned_hamming: None,
        has_previous_anchor: None,
        mask_rects: None,
        som_badges: None,
        som_theme: None,
        som_max_badges: None,
    };
    let request = validate_burst_options(&input).unwrap();
    assert_eq!((request.handle, request.process_id), (0x123, 42));
    assert_eq!((request.max_observe_ms, request.quiet_ms), (2_000, 300));
    assert_eq!(request.config, BurstConfig::default());
    assert!(!request.has_previous_anchor);
    assert_eq!(
        (request.overlays.masks.len(), request.overlays.theme, request.overlays.max_badges),
        (0, SomTheme::Day, 40)
    );

    for (observe, quiet) in [(300.0, 300.0), (299.0, 300.0), (0.0, 1.0), (2_000.5, 300.0)] {
        input.max_observe_ms = observe;
        input.quiet_ms = quiet;
        rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    }
    input.max_observe_ms = 2_000.0;
    input.quiet_ms = 300.0;
    input.process_id = 0.0;
    rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    input.process_id = 42.0;
    for invalid in ["", "0123456789abcde", "0123456789abcdef0", "0123456789ABCDEF", "0123456789abcdeg"] {
        input.prev_end_hash = Some(invalid.to_owned());
        rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    }
    input.prev_end_hash = Some("0123456789abcdef".to_owned());
    let request = validate_burst_options(&input).unwrap();
    assert_eq!(request.config.prev_end_hash, Some(0x0123_4567_89ab_cdef));
    assert!(request.has_previous_anchor);
    input.has_previous_anchor = Some(false);
    input.min_keyframe_gap_ms = Some(120.0);
    input.max_keyframes = Some(12.0);
    input.min_dirty_ratio = Some(0.025);
    input.max_aligned_hamming = Some(6.0);
    let tuned = validate_burst_options(&input).unwrap();
    assert!(!tuned.has_previous_anchor);
    assert_eq!(tuned.config.min_keyframe_gap_ms, 120);
    assert_eq!(tuned.config.max_keyframes, 12);
    assert!((tuned.config.min_dirty_ratio - 2.5).abs() < 0.0001);
    assert_eq!(tuned.config.max_aligned_hamming, 6);
    for invalid in [-1.0, 60_001.0, 1.5, f64::NAN] {
        input.min_keyframe_gap_ms = Some(invalid);
        rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    }
    input.min_keyframe_gap_ms = None;
    for invalid in [0.0, 33.0, 1.5, f64::NAN] {
        input.max_keyframes = Some(invalid);
        rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    }
    input.max_keyframes = None;
    for invalid in [-0.01, 1.01, f64::NAN, f64::INFINITY] {
        input.min_dirty_ratio = Some(invalid);
        rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    }
    input.min_dirty_ratio = Some(0.0);
    assert_eq!(validate_burst_options(&input).unwrap().config.min_dirty_ratio, 0.0);
    input.min_dirty_ratio = Some(1.0);
    assert_eq!(validate_burst_options(&input).unwrap().config.min_dirty_ratio, 100.0);
    input.min_dirty_ratio = None;
    for invalid in [-1.0, 65.0, 0.5, f64::NAN] {
        input.max_aligned_hamming = Some(invalid);
        rejected(validate_burst_options(&input), "INVALID_ARGUMENT");
    }
    input.max_aligned_hamming = None;
    input.mask_rects = Some(vec![region(0.0, 0.0, 4.0, 4.0)]);
    input.som_theme = Some("night".to_owned());
    let request = validate_burst_options(&input).unwrap();
    assert!(request.overlays.has_masks());
    assert_eq!(request.overlays.theme, SomTheme::Night);
}
#[test]
fn frame_crop_maps_window_relative_overlays_onto_the_captured_frame() {
    let full = CaptureRegion { left: 0, top: 0, width: 1046, height: 693 };
    // A 1060x700 window rectangle hides 7px borders left, right, and below the 1046x693 frame.
    let crop = frame_crop(1060, 700, &full, 1046, 693);
    assert_eq!(crop, CaptureRegion { left: 7, top: 0, width: 1046, height: 693 });
    let region = CaptureRegion { left: 10, top: 20, width: 100, height: 50 };
    assert_eq!(frame_crop(1060, 700, &region, 1046, 693), CaptureRegion { left: 17, top: 20, width: 100, height: 50 });
    // A frame larger than or equal to the rectangle starts at the window origin.
    assert_eq!(frame_crop(100, 100, &region, 100, 100), region);
    assert_eq!(frame_crop(100, 100, &region, 120, 130), region);
    // An odd difference keeps the extra pixel below the frame.
    assert_eq!(frame_crop(101, 100, &full, 100, 100), CaptureRegion { left: 0, top: 0, width: 1046, height: 693 });
}