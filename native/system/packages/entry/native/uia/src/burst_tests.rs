use crate::burst::*;
use crate::capture::CaptureRegion;
use crate::som::{DARK_BGRA, SomBadge, SomTheme, TIMESTAMP_BAR_HEIGHT};

fn rect(left: u32, top: u32, width: u32, height: u32) -> CaptureRegion {
    CaptureRegion {
        left,
        top,
        width,
        height,
    }
}

fn flat(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    color.iter().copied().cycle().take(width as usize * height as usize * 4).collect()
}

fn paint(pixels: &mut [u8], width: u32, region: &CaptureRegion, color: [u8; 4]) {
    for y in region.top..region.top + region.height {
        for x in region.left..region.left + region.width {
            let offset = ((y * width + x) * 4) as usize;
            pixels[offset..offset + 4].copy_from_slice(&color);
        }
    }
}

fn frame(timestamp_ms: u64, pixels: Vec<u8>) -> BurstFrame {
    BurstFrame {
        timestamp_ms,
        width: 64,
        height: 32,
        pixels,
    }
}

fn config(prev_end_hash: Option<u64>) -> BurstConfig {
    BurstConfig {
        tile_size: 8,
        mad_threshold: 6,
        min_dirty_ratio: 0.5,
        min_keyframe_gap_ms: 50,
        max_keyframes: 4,
        max_aligned_hamming: 10,
        prev_end_hash,
    }
}

fn near(percent: f32, expected: f32) -> bool {
    (percent - expected).abs() < 0.001
}

#[test]
fn dhash64_is_deterministic_and_wire_formatted_as_sixteen_lowercase_hex_digits() {
    let white = flat(32, 32, [0xFF; 4]);
    assert_eq!(compute_dhash64(&white, 32, 32), 0, "flat frames have no gradient");
    assert_eq!(compute_dhash64(&[], 0, 0), 0);
    let mut gradient = flat(64, 64, [0xFF; 4]);
    paint(&mut gradient, 64, &rect(32, 0, 32, 64), [0x00, 0x00, 0x00, 0xFF]);
    let hash = compute_dhash64(&gradient, 64, 64);
    // Cells 0..3 are white, cell 4 straddles the edge (4 white + 3 black columns), cells 5..8 are black.
    assert_eq!(hash, 0x1818_1818_1818_1818, "each row has two descending steps around the edge cell");
    assert_eq!(compute_dhash64(&gradient, 64, 64), hash);
    let mut flipped = flat(64, 64, [0x00, 0x00, 0x00, 0xFF]);
    paint(&mut flipped, 64, &rect(32, 0, 32, 64), [0xFF; 4]);
    assert_eq!(compute_dhash64(&flipped, 64, 64), 0, "the mirrored frame only ascends");
    assert_eq!(hamming_distance(hash, 0), 16);
    assert_eq!(hamming_distance(hash, hash), 0);
    assert_eq!(hash_hex(0x1234_5678_9ABC_DEF0), "123456789abcdef0");
    assert_eq!(hash_hex(0).len(), 16);
}

#[test]
fn tile_diff_merges_adjacent_dirty_tiles_and_keeps_edge_tiles() {
    let base = flat(64, 64, [0x10, 0x10, 0x10, 0xFF]);
    let mut one = base.clone();
    paint(&mut one, 64, &rect(0, 0, 32, 32), [0x40, 0x40, 0x40, 0xFF]);
    let diff = tile_diff(&base, &one, 64, 64, 32, 6);
    assert_eq!((diff.tiles_x, diff.tiles_y, diff.total_tiles), (2, 2, 4));
    assert_eq!(diff.dirty_tiles, 1);
    assert!(near(diff.dirty_pct, 25.0));
    assert_eq!(diff.dirty_boxes, [rect(0, 0, 32, 32)]);

    let mut two = base.clone();
    paint(&mut two, 64, &rect(0, 0, 32, 64), [0x40, 0x40, 0x40, 0xFF]);
    let diff = tile_diff(&base, &two, 64, 64, 32, 6);
    assert_eq!(diff.dirty_tiles, 2);
    assert_eq!(diff.dirty_boxes, [rect(0, 0, 32, 64)], "vertically adjacent tiles merge");

    let mut diagonal = base.clone();
    paint(&mut diagonal, 64, &rect(0, 0, 32, 32), [0x40, 0x40, 0x40, 0xFF]);
    paint(&mut diagonal, 64, &rect(32, 32, 32, 32), [0x40, 0x40, 0x40, 0xFF]);
    let diff = tile_diff(&base, &diagonal, 64, 64, 32, 6);
    assert_eq!(diff.dirty_boxes, [rect(0, 0, 32, 32), rect(32, 32, 32, 32)], "diagonal tiles stay separate");
    assert!(near(diff.dirty_pct, 50.0));

    let mut faint = base.clone();
    paint(&mut faint, 64, &rect(0, 0, 64, 64), [0x14, 0x14, 0x14, 0xFF]);
    assert_eq!(tile_diff(&base, &faint, 64, 64, 32, 6).dirty_tiles, 0, "MAD 4 stays below 6");
    let mut exact = base.clone();
    paint(&mut exact, 64, &rect(0, 0, 64, 64), [0x16, 0x16, 0x16, 0xFF]);
    assert_eq!(tile_diff(&base, &exact, 64, 64, 32, 6).dirty_tiles, 4, "MAD 6 is dirty");

    let edge_base = flat(40, 20, [0x00, 0x00, 0x00, 0xFF]);
    let mut edge = edge_base.clone();
    paint(&mut edge, 40, &rect(32, 0, 8, 20), [0xFF, 0xFF, 0xFF, 0xFF]);
    let diff = tile_diff(&edge_base, &edge, 40, 20, 32, 6);
    assert_eq!((diff.tiles_x, diff.tiles_y), (2, 1), "the 8px remainder is its own tile");
    assert_eq!(diff.dirty_boxes, [rect(32, 0, 8, 20)]);
    assert_eq!(tile_diff(&[], &[], 0, 0, 0, 6).total_tiles, 0);
    assert_eq!(tile_diff(&edge_base, &edge, 40, 20, 0, 6).dirty_tiles, 160, "tile size zero becomes one pixel per tile");
}

#[test]
fn accumulator_filters_noise_coalesces_jitter_and_preserves_endpoints_under_the_cap() {
    let base = flat(64, 32, [0x00, 0x00, 0x00, 0xFF]);
    let mut accumulator = BurstAccumulator::new(config(None));
    assert!(accumulator.is_empty());
    let first = accumulator.push(frame(0, base.clone()));
    assert_eq!(first, FrameOutcome { dirty_pct: 0.0, meaningful: true, retained: true });

    let mut noise = base.clone();
    paint(&mut noise, 64, &rect(0, 0, 8, 8), [0x03, 0x03, 0x03, 0xFF]);
    let outcome = accumulator.push(frame(20, noise));
    assert_eq!(outcome, FrameOutcome { dirty_pct: 0.0, meaningful: false, retained: false });

    let mut small = base.clone();
    paint(&mut small, 64, &rect(0, 0, 8, 8), [0xFF, 0xFF, 0xFF, 0xFF]);
    let outcome = accumulator.push(frame(30, small));
    assert_eq!(outcome, FrameOutcome { dirty_pct: 3.125, meaningful: true, retained: true }, "one of 32 tiles is 3.125%");

    let mut jitter = base.clone();
    paint(&mut jitter, 64, &rect(0, 0, 8, 8), [0x80, 0x80, 0x80, 0xFF]);
    let outcome = accumulator.push(frame(60, jitter));
    assert!(outcome.retained);
    let summary = accumulator.clone().finish();
    assert_eq!(summary.keyframes.len(), 2, "a frame within 50ms replaces the previous transient");
    assert_eq!(summary.keyframes[1].timestamp_ms, 60, "the latest settled frame of the gap is kept");
    assert_eq!(summary.keyframes_deduped, 2);

    for (index, timestamp) in [200u64, 400, 600, 800, 1000].into_iter().enumerate() {
        let mut step = base.clone();
        paint(&mut step, 64, &rect(8 + index as u32 * 8, 16, 8, 8), [0xC0, 0xC0, 0xC0, 0xFF]);
        accumulator.push(frame(timestamp, step));
    }
    let summary = accumulator.finish();
    assert_eq!(summary.frames_seen, 9);
    assert_eq!(summary.keyframes.len(), 4, "the cap keeps four keyframes");
    assert_eq!(summary.keyframes[0].timestamp_ms, 0, "F0 survives the cap");
    assert_eq!(summary.keyframes[3].timestamp_ms, 1000, "Fn survives the cap");
    assert_eq!(summary.seam, SeamContinuity::Initial);
    assert_eq!(summary.observed_ms, 1000);
    assert!(summary.dirty_pct > 0.0 && summary.dirty_pct <= 100.0);
    assert!(!summary.dirty_boxes.is_empty());
    assert_eq!(summary.end_hash, summary.keyframes[3].dhash);
    assert_eq!(summary.keyframes_deduped, 2 + 3, "noise, jitter, and the three capped intermediates");
}

#[test]
fn accumulator_ignores_frames_of_a_different_size() {
    let mut accumulator = BurstAccumulator::new(config(None));
    accumulator.push(frame(0, flat(64, 32, [0; 4])));
    let outcome = accumulator.push(BurstFrame {
        timestamp_ms: 10,
        width: 32,
        height: 32,
        pixels: flat(32, 32, [0xFF; 4]),
    });
    assert_eq!(outcome, FrameOutcome { dirty_pct: 0.0, meaningful: false, retained: false });
    assert_eq!(accumulator.finish().keyframes_deduped, 1);
}

#[test]
fn observed_duration_extends_to_the_silent_end_of_the_observation() {
    let base = flat(64, 32, [0x10, 0x10, 0x10, 0xFF]);
    let mut accumulator = BurstAccumulator::new(config(None));
    accumulator.push(frame(0, base.clone()));
    assert_eq!(accumulator.finish().observed_ms, 0, "one frame spans no time by itself");
    let mut accumulator = BurstAccumulator::new(config(None));
    accumulator.push(frame(100, base.clone()));
    accumulator.push(frame(150, base.clone()));
    accumulator.observe_until(520);
    assert_eq!(accumulator.finish().observed_ms, 420, "measured from F0 to the end of the observation");
    let mut accumulator = BurstAccumulator::new(config(None));
    accumulator.push(frame(0, base));
    accumulator.observe_until(50);
    accumulator.observe_until(20);
    assert_eq!(accumulator.finish().observed_ms, 50, "a later frame keeps the longer observation");
}

#[test]
fn seam_continuity_follows_the_previous_end_hash() {
    let base = flat(64, 32, [0x10, 0x10, 0x10, 0xFF]);
    let hash = compute_dhash64(&base, 64, 32);
    let mut initial = BurstAccumulator::new(config(None));
    initial.push(frame(0, base.clone()));
    assert_eq!(initial.finish().seam, SeamContinuity::Initial);

    let mut aligned = BurstAccumulator::new(config(Some(hash)));
    aligned.push(frame(0, base.clone()));
    let summary = aligned.finish();
    assert_eq!(summary.seam, SeamContinuity::Aligned);
    assert_eq!(summary.seam.as_str(), "aligned");

    let mut drifted = BurstAccumulator::new(config(Some(hash ^ u64::MAX)));
    let mut other = base.clone();
    paint(&mut other, 64, &rect(0, 0, 64, 32), [0xF0, 0xF0, 0xF0, 0xFF]);
    drifted.push(frame(0, other));
    let summary = drifted.finish();
    assert_eq!(summary.seam, SeamContinuity::ExternalDriftDetected);
    assert_eq!(summary.seam.as_str(), "external_drift_detected");
    assert_eq!(summary.dirty_pct, 0.0, "drift is about the previous segment, not this burst");
}

fn summary(seam: SeamContinuity, dirty_pct: f32, keyframes: usize) -> BurstSummary {
    let pixels = flat(8, 8, [0x40, 0x40, 0x40, 0xFF]);
    let keyframes: Vec<Keyframe> = (0..keyframes)
        .map(|index| Keyframe {
            timestamp_ms: index as u64 * 100,
            width: 8,
            height: 8,
            pixels: pixels.clone(),
            dhash: index as u64,
            entropy: 1.0,
        })
        .collect();
    BurstSummary {
        seam,
        end_hash: 0,
        dirty_pct,
        dirty_boxes: if dirty_pct > 0.0 {
            vec![rect(1, 1, 3, 3)]
        } else {
            Vec::new()
        },
        frames_seen: keyframes.len() as u32,
        keyframes,
        keyframes_deduped: 0,
        observed_ms: 0,
    }
}

#[test]
fn layout_selection_matches_the_budget_table() {
    let cases: [(SeamContinuity, f32, bool, BurstLayout); 10] = [
        (SeamContinuity::Initial, 0.0, false, BurstLayout::Static),
        (SeamContinuity::Aligned, 0.0, true, BurstLayout::Static),
        (SeamContinuity::ExternalDriftDetected, 0.0, true, BurstLayout::AnchorWithRoiStrip),
        (SeamContinuity::Aligned, 5.0, true, BurstLayout::RoiStripOnly),
        (SeamContinuity::Aligned, 15.0, true, BurstLayout::RoiStripOnly),
        (SeamContinuity::Aligned, 15.1, true, BurstLayout::AnchorWithRoiStrip),
        (SeamContinuity::Initial, 5.0, false, BurstLayout::AnchorWithRoiStrip),
        (SeamContinuity::ExternalDriftDetected, 5.0, true, BurstLayout::AnchorWithRoiStrip),
        (SeamContinuity::Aligned, 55.0, true, BurstLayout::AnchorWithRoiStrip),
        (SeamContinuity::Aligned, 55.1, true, BurstLayout::AnchorWithTransitionStrip),
    ];
    for (seam, dirty_pct, has_previous_anchor, expected) in cases {
        assert_eq!(
            select_layout(&summary(seam, dirty_pct, 3), has_previous_anchor),
            expected,
            "{seam:?} at {dirty_pct}% with previous anchor {has_previous_anchor}"
        );
    }
    for layout in [
        BurstLayout::Static,
        BurstLayout::RoiStripOnly,
        BurstLayout::AnchorWithRoiStrip,
        BurstLayout::AnchorWithTransitionStrip,
    ] {
        assert_eq!(layout.as_str().len(), layout.as_str().trim().len());
    }
}

fn options(max_dimension: u32, max_image_pixels: u32) -> ComposeOptions<'static> {
    ComposeOptions {
        max_dimension,
        max_image_pixels,
        badges: &[],
        theme: SomTheme::Day,
        max_badges: 40,
        has_previous_anchor: true,
    }
}

#[test]
fn static_bursts_produce_no_image() {
    let image = compose_burst_image(&summary(SeamContinuity::Aligned, 0.0, 1), &options(1_000, 1_000_000));
    assert!(image.is_none());
    assert!(compose_burst_image(&summary(SeamContinuity::Initial, 0.0, 0), &options(1_000, 1_000_000)).is_none());
}

fn marked_summary() -> BurstSummary {
    let mut value = summary(SeamContinuity::Aligned, 5.0, 3);
    let final_frame = value.keyframes.last_mut().unwrap();
    final_frame.pixels = flat(8, 8, [0xEE, 0xEE, 0xEE, 0xFF]);
    value
}

#[test]
fn roi_strip_only_tiles_native_crops_with_timestamp_headers() {
    let image = compose_burst_image(&marked_summary(), &options(1_000, 1_000_000)).unwrap();
    assert_eq!(image.layout, BurstLayout::RoiStripOnly);
    assert_eq!((image.width, image.height), (3 + 2 + 3, 3 + TIMESTAMP_BAR_HEIGHT));
    assert_eq!(image.anchor_width, 8);
    let header = |x: u32| {
        let offset = x as usize * 4;
        <[u8; 4]>::try_from(&image.pixels[offset..offset + 4]).unwrap()
    };
    assert_eq!(header(0), DARK_BGRA);
    assert_eq!(header(3), DARK_BGRA, "gap between tiles stays dark");
    assert_eq!(header(5), DARK_BGRA, "the second tile has its own header");
    let tile = |x: u32, y: u32| {
        let offset = ((y * image.width + x) * 4) as usize;
        <[u8; 4]>::try_from(&image.pixels[offset..offset + 4]).unwrap()
    };
    assert_eq!(tile(0, TIMESTAMP_BAR_HEIGHT), [0x40, 0x40, 0x40, 0xFF], "F1 crop at native scale");
    assert_eq!(tile(5, TIMESTAMP_BAR_HEIGHT), [0xEE, 0xEE, 0xEE, 0xFF], "F0 is dropped from an aligned strip");
}

fn resized(value: &mut BurstSummary, size: u32) {
    for keyframe in &mut value.keyframes {
        keyframe.width = size;
        keyframe.height = size;
        keyframe.pixels = flat(size, size, [0x40, 0x40, 0x40, 0xFF]);
    }
}

#[test]
fn anchor_layout_keeps_the_final_frame_at_the_origin_below_a_divider_with_badges() {
    let badges = [SomBadge {
        rect: rect(0, 0, 2, 2),
        label: "1".to_owned(),
    }];
    let mut compose = options(1_000, 1_000_000);
    compose.badges = &badges;
    compose.theme = SomTheme::Night;
    let mut value = summary(SeamContinuity::Initial, 5.0, 2);
    resized(&mut value, 16);
    value.keyframes[1].pixels = flat(16, 16, [0xEE, 0xEE, 0xEE, 0xFF]);
    let image = compose_burst_image(&value, &compose).unwrap();
    assert_eq!(image.layout, BurstLayout::AnchorWithRoiStrip);
    assert_eq!((image.anchor_width, image.anchor_height), (16, 16));
    assert_eq!((image.width, image.height), (16, 16 + DIVIDER + 3 + TIMESTAMP_BAR_HEIGHT));
    let pixel = |x: u32, y: u32| {
        let offset = ((y * image.width + x) * 4) as usize;
        <[u8; 4]>::try_from(&image.pixels[offset..offset + 4]).unwrap()
    };
    assert_eq!(pixel(0, 0), [0xFF; 4], "the badge border marks the final frame at (0, 0)");
    assert_eq!(pixel(1, 1), SomTheme::Night.accent());
    assert_eq!(pixel(15, 0), [0xEE, 0xEE, 0xEE, 0xFF], "Fn fills the anchor row");
    assert_eq!(pixel(15, 15), [0xEE, 0xEE, 0xEE, 0xFF]);
    assert_eq!(pixel(0, 16), DARK_BGRA, "2px divider");
    assert_eq!(pixel(15, 17), DARK_BGRA);
    assert_eq!(pixel(0, 18), DARK_BGRA, "strip header");
    assert_eq!(pixel(15, 18), DARK_BGRA, "unused strip width stays dark");
    assert_eq!(pixel(0, 18 + TIMESTAMP_BAR_HEIGHT), [0x40, 0x40, 0x40, 0xFF], "F0 crop follows as a bridge frame");

    let mut unmarked = summary(SeamContinuity::ExternalDriftDetected, 0.0, 1);
    resized(&mut unmarked, 8);
    unmarked.keyframes[0].pixels = flat(8, 8, [0x11, 0x22, 0x33, 0xFF]);
    let image = compose_burst_image(&unmarked, &options(1_000, 1_000_000)).unwrap();
    assert_eq!(image.layout, BurstLayout::AnchorWithRoiStrip);
    assert_eq!((image.width, image.height), (8, 8), "a drifted but still burst returns the anchor alone");
    assert_eq!(image.pixels, flat(8, 8, [0x11, 0x22, 0x33, 0xFF]));
}

#[test]
fn anchor_layout_downscales_only_the_strip_or_falls_back_to_the_anchor() {
    let value = summary(SeamContinuity::Initial, 5.0, 2);
    // Native: 8 x (8 + 2 + 17) = 216 pixels; halved strip: 8 x (8 + 2 + 15) = 200 pixels; anchor alone: 64.
    let tight = compose_burst_image(&value, &options(1_000, 216)).unwrap();
    assert_eq!((tight.width, tight.height), (8, 8 + DIVIDER + 3 + TIMESTAMP_BAR_HEIGHT), "native strip tiles");
    let scaled = compose_burst_image(&value, &options(1_000, 200)).unwrap();
    assert_eq!((scaled.anchor_width, scaled.anchor_height), (8, 8));
    assert_eq!((scaled.width, scaled.height), (8, 8 + DIVIDER + 1 + TIMESTAMP_BAR_HEIGHT));
    let pixel = |image: &CompositeImage, x: u32, y: u32| {
        let offset = ((y * image.width + x) * 4) as usize;
        <[u8; 4]>::try_from(&image.pixels[offset..offset + 4]).unwrap()
    };
    assert_eq!(pixel(&scaled, 7, 7), [0x40, 0x40, 0x40, 0xFF], "Fn is never resampled");
    let anchor_only = compose_burst_image(&value, &options(1_000, 199)).unwrap();
    assert_eq!((anchor_only.width, anchor_only.height), (8, 8), "no strip scale fits, so the anchor is returned alone");
}

#[test]
fn transition_strip_uses_full_frame_thumbnails() {
    let mut value = summary(SeamContinuity::Aligned, 80.0, 3);
    for keyframe in &mut value.keyframes {
        keyframe.width = 64;
        keyframe.height = 32;
        keyframe.pixels = flat(64, 32, [0x40, 0x40, 0x40, 0xFF]);
    }
    // Native thumbnails need 130px of width; halving fits two 32px thumbnails into the 100px budget.
    let image = compose_burst_image(&value, &options(100, 1_000_000)).unwrap();
    assert_eq!(image.layout, BurstLayout::AnchorWithTransitionStrip);
    assert_eq!((image.anchor_width, image.anchor_height), (64, 32));
    assert_eq!((image.width, image.height), (32 + 2 + 32, 32 + DIVIDER + 16 + TIMESTAMP_BAR_HEIGHT));
    let anchor = compose_burst_image(&value, &options(64, 64)).unwrap();
    assert_eq!((anchor.width, anchor.height), (64, 32), "thumbnails that would vanish leave the anchor alone");
}
#[test]
fn crop_and_downscale_are_clamped_box_filters() {
    let source = flat(4, 2, [0x10, 0x20, 0x30, 0x40]);
    let (crop, width, height) = crop_bgra(&source, 4, 2, &rect(3, 1, 10, 10));
    assert_eq!((width, height), (1, 1));
    assert_eq!(crop, vec![0x10, 0x20, 0x30, 0x40]);
    let (crop, width, height) = crop_bgra(&source, 4, 2, &rect(9, 9, 1, 1));
    assert_eq!((width, height), (0, 0));
    assert!(crop.is_empty());

    let mut quarters = flat(2, 2, [0, 0, 0, 0xFF]);
    paint(&mut quarters, 2, &rect(1, 0, 1, 1), [0x40, 0x40, 0x40, 0xFF]);
    paint(&mut quarters, 2, &rect(0, 1, 1, 1), [0x80, 0x80, 0x80, 0xFF]);
    paint(&mut quarters, 2, &rect(1, 1, 1, 1), [0xC0, 0xC0, 0xC0, 0xFF]);
    let (small, width, height) = downscale_bgra(&quarters, 2, 2, 2);
    assert_eq!((width, height), (1, 1));
    assert_eq!(small, vec![0x60, 0x60, 0x60, 0xFF], "(0 + 0x40 + 0x80 + 0xC0) / 4");
    assert_eq!(downscale_bgra(&quarters, 2, 2, 1).0, quarters);
    assert_eq!(union_region(&[rect(1, 2, 3, 4), rect(5, 1, 2, 2)]), Some(rect(1, 1, 6, 5)));
    assert_eq!(union_region(&[]), None);
    assert_eq!(luminance(&[0xFF, 0x00, 0x00, 0xFF]), 28);
}
