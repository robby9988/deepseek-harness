use crate::overlay::*;

fn rejected<T>(result: OverlayResult<T>, code: &str) {
    let Err(error) = result else {
        panic!("Expected OVERLAY_{code}");
    };
    assert_eq!(error.code, format!("OVERLAY_{code}"));
    assert!(!error.message.is_empty());
}

#[test]
fn palettes_match_klein_blue_and_mecha_red_tokens() {
    assert_eq!(OverlayTheme::parse("day"), Some(OverlayTheme::Day));
    assert_eq!(OverlayTheme::parse("night"), Some(OverlayTheme::Night));
    assert_eq!(OverlayTheme::parse("dusk"), None);
    let day = OverlayTheme::Day.palette();
    assert_eq!(day.accent, [0xA7, 0x2F, 0x00, 0xFF]);
    assert_eq!(day.pill_bg, [0xEE, 0xF5, 0xF7, 0xFF]);
    assert_eq!(day.pill_text, [0x1F, 0x17, 0x14, 0xFF]);
    let night = OverlayTheme::Night.palette();
    assert_eq!(night.accent, [0x2D, 0x2E, 0xE6, 0xFF]);
    assert_eq!(night.pill_bg, [0x1D, 0x18, 0x16, 0xFF]);
    assert_eq!(night.pill_text, [0xF8, 0xF4, 0xF2, 0xFF]);
}

#[test]
fn validation_checks_bounds_theme_and_label_limits() {
    let valid = validate_target(&OverlayTargetOptions {
        left: -100.0,
        top: 50.0,
        width: 240.0,
        height: 120.0,
        theme: "day".to_owned(),
        label: Some("Agent clicking 中文".to_owned()),
        crosshair_x: Some(20.0),
        crosshair_y: Some(110.0),
    })
    .unwrap();
    assert_eq!((valid.left, valid.top, valid.width, valid.height), (-100, 50, 240, 120));
    assert_eq!(valid.crosshair_x, Some(20));
    assert_eq!(valid.crosshair_y, Some(110));

    rejected(
        validate_target(&OverlayTargetOptions {
            left: 0.5,
            top: 0.0,
            width: 10.0,
            height: 10.0,
            theme: "day".to_owned(),
            label: None,
            crosshair_x: None,
            crosshair_y: None,
        }),
        "INVALID_ARGUMENT",
    );
    rejected(
        validate_target(&OverlayTargetOptions {
            left: 0.0,
            top: 0.0,
            width: 0.0,
            height: 10.0,
            theme: "day".to_owned(),
            label: None,
            crosshair_x: None,
            crosshair_y: None,
        }),
        "INVALID_ARGUMENT",
    );
    rejected(
        validate_target(&OverlayTargetOptions {
            left: 0.0,
            top: 0.0,
            width: 10.0,
            height: 10.0,
            theme: "sepia".to_owned(),
            label: None,
            crosshair_x: None,
            crosshair_y: None,
        }),
        "INVALID_ARGUMENT",
    );
    rejected(validate_label("bad\0label", "label"), "INVALID_ARGUMENT");
    rejected(
        validate_label(&"字".repeat(MAX_LABEL_CHARS + 1), "label"),
        "INVALID_ARGUMENT",
    );
    assert_eq!(
        validate_label(&"字".repeat(MAX_LABEL_CHARS), "label")
            .unwrap()
            .chars()
            .count(),
        MAX_LABEL_CHARS
    );
}

#[test]
fn chrome_rasterizer_paints_opaque_frame_crosshair_and_pill() {
    let request = OverlayTargetRequest {
        left: 100,
        top: 200,
        width: 120,
        height: 60,
        theme: OverlayTheme::Night,
        label: Some("HUD".to_owned()),
        crosshair_x: Some(160),
        crosshair_y: Some(230),
    };
    let mut pixels = vec![0u8; 120 * 60 * 4];
    let pill = render_overlay_chrome(&mut pixels, &request, true, 50).unwrap();
    let at = |x: u32, y: u32| -> [u8; 4] {
        let offset = ((y * 120 + x) * 4) as usize;
        [pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]]
    };
    let palette = OverlayTheme::Night.palette();
    assert_eq!(at(0, 0), palette.accent);
    assert_eq!(at(119, 59), palette.accent);
    assert_eq!(at(60, 30), palette.accent, "crosshair center intersection");
    assert_eq!(at(100, 50), [0, 0, 0, 0], "interior stays click-through transparent");
    assert_eq!(at(pill.left, pill.top), palette.accent);
    assert_eq!(at(pill.left + 2, pill.top + 2), palette.pill_bg);
}
