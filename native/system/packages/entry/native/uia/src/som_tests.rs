use crate::capture::CaptureRegion;
use crate::som::*;

fn rect(left: u32, top: u32, width: u32, height: u32) -> CaptureRegion {
    CaptureRegion {
        left,
        top,
        width,
        height,
    }
}

fn frame(width: u32, height: u32) -> Vec<u8> {
    vec![0x7F; width as usize * height as usize * 4]
}

fn pixel(pixels: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
    let offset = (y * width + x) as usize * 4;
    pixels[offset..offset + 4].try_into().unwrap()
}

fn count_color(pixels: &[u8], color: [u8; 4]) -> usize {
    pixels.chunks_exact(4).filter(|px| *px == color).count()
}

#[test]
fn masks_paint_exact_dark_pixels_and_clamp_without_panicking() {
    let mut pixels = frame(8, 6);
    apply_bgra_masks(&mut pixels, 8, 6, &[rect(2, 1, 3, 2)]);
    for y in 0..6 {
        for x in 0..8 {
            let inside = (2..5).contains(&x) && (1..3).contains(&y);
            assert_eq!(
                pixel(&pixels, 8, x, y),
                if inside { DARK_BGRA } else { [0x7F; 4] },
                "pixel ({x}, {y})"
            );
        }
    }
    assert_eq!(DARK_BGRA, [0x11, 0x0D, 0x0B, 0xFF], "#0B0D11 as BGRA");

    let mut pixels = frame(4, 4);
    apply_bgra_masks(
        &mut pixels,
        4,
        4,
        &[
            rect(0, 0, 100, 100),
            rect(10, 10, 5, 5),
            rect(0, 0, 0, 0),
            CaptureRegion {
                left: u32::MAX,
                top: u32::MAX,
                width: u32::MAX,
                height: u32::MAX,
            },
        ],
    );
    assert_eq!(count_color(&pixels, DARK_BGRA), 16, "only the frame is painted");
    let mut empty = Vec::new();
    apply_bgra_masks(&mut empty, 0, 0, &[rect(0, 0, 1, 1)]);
    assert!(empty.is_empty());
    apply_bgra_masks(&mut [], 10, 10, &[rect(0, 0, 10, 10)]);
}

#[test]
fn theme_vocabulary_and_accents_are_fixed() {
    assert_eq!(SomTheme::parse("day"), Some(SomTheme::Day));
    assert_eq!(SomTheme::parse("night"), Some(SomTheme::Night));
    for invalid in ["", "Day", "dark", "night "] {
        assert_eq!(SomTheme::parse(invalid), None);
    }
    assert_eq!(SomTheme::Day.accent(), [0xA7, 0x2F, 0x00, 0xFF], "Klein Blue #002FA7");
    assert_eq!(SomTheme::Night.accent(), [0x2D, 0x2E, 0xE6, 0xFF], "Mecha Red #E62E2D");
}

#[test]
fn badge_width_scales_with_label_length_up_to_four_characters() {
    assert_eq!(badge_width("1"), 11);
    assert_eq!(badge_width("40"), 17);
    assert_eq!(badge_width("v1"), 17);
    assert_eq!(badge_width("1234"), 29);
    assert_eq!(badge_width("123456"), 29, "labels longer than four characters are cut");
}

#[test]
fn sparse_som_draws_bordered_accent_pills_with_white_digits_and_counts_them() {
    let width = 64;
    let height = 40;
    let mut pixels = frame(width, height);
    let drawn = draw_sparse_som(
        &mut pixels,
        width,
        height,
        &[SomBadge {
            rect: rect(10, 10, 30, 20),
            label: "7".to_owned(),
        }],
        SomTheme::Day,
        DEFAULT_MAX_BADGES,
    );
    assert_eq!(drawn, 1);
    assert_eq!(pixel(&pixels, width, 10, 10), WHITE_BGRA, "corner pixel is the border");
    assert_eq!(pixel(&pixels, width, 11, 11), SomTheme::Day.accent(), "inside is the accent");
    assert_eq!(pixel(&pixels, width, 20, 10), WHITE_BGRA, "top-right border");
    assert_eq!(pixel(&pixels, width, 10, 21), WHITE_BGRA, "bottom-left border");
    assert_eq!(pixel(&pixels, width, 20, 21), WHITE_BGRA, "bottom-right border: the pill spans 11x12");
    assert_eq!(pixel(&pixels, width, 21, 21), [0x7F; 4], "pixel after the pill is untouched");
    assert_eq!(pixel(&pixels, width, 0, 0), [0x7F; 4]);
    let white = count_color(&pixels, WHITE_BGRA);
    let border = 11 * 12 - 9 * 10;
    assert!(white > border, "digit pixels add white beyond the {border} border pixels: {white}");
    assert!(count_color(&pixels, SomTheme::Day.accent()) > 0);

    let mut night = frame(width, height);
    assert_eq!(
        draw_sparse_som(
            &mut night,
            width,
            height,
            &[SomBadge {
                rect: rect(0, 0, 5, 5),
                label: "v1".to_owned(),
            }],
            SomTheme::Night,
            DEFAULT_MAX_BADGES,
        ),
        1
    );
    assert_eq!(pixel(&night, width, 1, 1), SomTheme::Night.accent());
    assert_eq!(draw_sparse_som(&mut night, width, height, &[], SomTheme::Night, DEFAULT_MAX_BADGES), 0);
}

#[test]
fn sparse_som_avoids_overlaps_with_four_corner_candidates_and_honors_the_cap() {
    let width = 80;
    let height = 60;
    let target = rect(10, 10, 40, 40);
    let badges = (1..=6)
        .map(|index| SomBadge {
            rect: target.clone(),
            label: index.to_string(),
        })
        .collect::<Vec<_>>();
    let mut pixels = frame(width, height);
    let drawn = draw_sparse_som(&mut pixels, width, height, &badges, SomTheme::Day, DEFAULT_MAX_BADGES);
    assert_eq!(drawn, 4, "a target offers four distinct corners");
    for (left, top) in [(10, 10), (39, 10), (10, 38), (39, 38)] {
        assert_eq!(pixel(&pixels, width, left, top), WHITE_BGRA, "pill at ({left}, {top})");
    }
    assert_eq!(pixel(&pixels, width, 50, 50), [0x7F; 4], "pills stay inside the target rectangle");
    let mut capped = frame(width, height);
    assert_eq!(draw_sparse_som(&mut capped, width, height, &badges, SomTheme::Day, 2), 2);
    let mut limited = frame(width, height);
    assert_eq!(
        draw_sparse_som(&mut limited, width, height, &badges, SomTheme::Day, 1_000),
        4,
        "the configured cap never exceeds forty and corners still bound placement"
    );
    let mut tiny = frame(6, 6);
    assert_eq!(
        draw_sparse_som(
            &mut tiny,
            6,
            6,
            &[SomBadge {
                rect: rect(0, 0, 2, 2),
                label: "1".to_owned(),
            }],
            SomTheme::Day,
            DEFAULT_MAX_BADGES,
        ),
        0,
        "a frame narrower than a pill receives no mark"
    );
    assert_eq!(tiny, vec![0x7F; 6 * 6 * 4]);
}

#[test]
fn timestamp_bar_fills_fourteen_dark_rows_with_a_white_label() {
    let width = 40;
    let height = 30;
    let mut pixels = frame(width, height);
    draw_timestamp_bar(&mut pixels, width, height, "+320ms");
    for y in 0..height {
        for x in 0..width {
            let expected = if y < TIMESTAMP_BAR_HEIGHT { DARK_BGRA } else { [0x7F; 4] };
            let actual = pixel(&pixels, width, x, y);
            if actual != expected {
                assert_eq!(actual, WHITE_BGRA, "only label pixels differ at ({x}, {y})");
                assert!(y >= 3 && y < 10 && x >= 4 && x < 4 + 6 * 6, "label stays inside the bar: ({x}, {y})");
            }
        }
    }
    let mut short = frame(10, 5);
    draw_timestamp_bar(&mut short, 10, 5, "+0ms");
    assert_eq!(count_color(&short, DARK_BGRA) + count_color(&short, WHITE_BGRA), 50, "a short frame is fully dark plus label");
}

#[test]
fn glyph_table_covers_tag_characters_and_folds_lowercase() {
    for character in "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ+-.:%/".chars() {
        assert!(glyph(character).iter().any(|row| *row != 0), "glyph {character}");
    }
    for lower in "abcdefghijklmnopqrstuvwxyz".chars() {
        assert_eq!(glyph(lower), glyph(lower.to_ascii_uppercase()), "fold {lower}");
    }
    assert_eq!(glyph(' '), [0; 7]);
    assert_eq!(glyph('é'), [0; 7], "unsupported characters render blank");
    assert_eq!(GLYPHS.len(), 43);
}
