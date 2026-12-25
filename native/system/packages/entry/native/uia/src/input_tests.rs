use crate::input::*;

fn rejected<T>(result: InputResult<T>, code: &str) {
    let Err(error) = result else {
        panic!("Expected INPUT_{code}");
    };
    assert_eq!(error.code, format!("INPUT_{code}"));
    assert!(!error.message.is_empty());
}

#[test]
fn vk_table_accepts_closed_vocabulary_and_rejects_unknown_keys() {
    for (name, expected_vk, expected_ext) in [
        ("ctrl", 0x11, false),
        ("ALT", 0x12, false),
        ("shift", 0x10, false),
        ("win", 0x5B, true),
        ("enter", 0x0D, false),
        ("tab", 0x09, false),
        ("esc", 0x1B, false),
        ("backspace", 0x08, false),
        ("delete", 0x2E, true),
        ("space", 0x20, false),
        ("up", 0x26, true),
        ("down", 0x28, true),
        ("left", 0x25, true),
        ("right", 0x27, true),
        ("home", 0x24, true),
        ("end", 0x23, true),
        ("pageup", 0x21, true),
        ("pagedown", 0x22, true),
        ("f1", 0x70, false),
        ("f12", 0x7B, false),
        ("a", 0x41, false),
        ("Z", 0x5A, false),
        ("0", 0x30, false),
        ("9", 0x39, false),
    ] {
        assert_eq!(
            parse_vk(name).unwrap(),
            KeySpec {
                vk: expected_vk,
                extended: expected_ext,
            },
            "{name}"
        );
    }
    for invalid in ["", " ", " enter", "f13", "f0", "meta", "control", "!", "中"] {
        rejected(parse_vk(invalid), "INVALID_ARGUMENT");
    }
    let combo = validate_key_combo(&KeyComboOptions {
        window_handle: "0x1".to_owned(),
        process_id: 1.0,
        keys: vec!["ctrl".to_owned(); MAX_KEYS + 1],
        kill_switch: None,
    });
    rejected(combo, "INVALID_ARGUMENT");
    let empty = validate_key_combo(&KeyComboOptions {
        window_handle: "0x1".to_owned(),
        process_id: 1.0,
        keys: vec![],
        kill_switch: None,
    });
    rejected(empty, "INVALID_ARGUMENT");
}

#[test]
fn unicode_encoding_preserves_cjk_and_rejects_nul_or_oversized_text() {
    assert_eq!(encode_unicode_units("").unwrap(), Vec::<u16>::new());
    let units = encode_unicode_units("Hi 中文 😀").unwrap();
    assert_eq!(String::from_utf16(&units).unwrap(), "Hi 中文 😀");
    rejected(encode_unicode_units("a\0b"), "INVALID_ARGUMENT");
    rejected(
        encode_unicode_units(&"a".repeat(MAX_TEXT_CHARS + 1)),
        "INVALID_ARGUMENT",
    );
    assert_eq!(
        encode_unicode_units(&"a".repeat(MAX_TEXT_CHARS)).unwrap().len(),
        MAX_TEXT_CHARS
    );
}

#[test]
fn uipi_rid_mapping_and_fail_closed_gate() {
    assert_eq!(integrity_level_from_rid(0x0000), IntegrityLevel::Untrusted);
    assert_eq!(integrity_level_from_rid(0x1000), IntegrityLevel::Low);
    assert_eq!(integrity_level_from_rid(0x2000), IntegrityLevel::Medium);
    assert_eq!(integrity_level_from_rid(0x2FFF), IntegrityLevel::Medium);
    assert_eq!(integrity_level_from_rid(0x3000), IntegrityLevel::High);
    assert_eq!(integrity_level_from_rid(0x4000), IntegrityLevel::System);
    assert_eq!(integrity_level_from_rid(0x5000), IntegrityLevel::System);

    assert!(check_uipi(RidQuery::Known(0x2000), RidQuery::Known(0x2000)).is_ok());
    assert!(check_uipi(RidQuery::Known(0x3000), RidQuery::Known(0x2000)).is_ok());
    rejected(
        check_uipi(RidQuery::Known(0x2000), RidQuery::Known(0x3000)),
        "UIPI_BLOCKED",
    );
    rejected(
        check_uipi(RidQuery::Known(0x3000), RidQuery::AccessDenied),
        "UIPI_BLOCKED",
    );
    rejected(
        check_uipi(RidQuery::Known(0x3000), RidQuery::Unavailable),
        "UIPI_BLOCKED",
    );
    rejected(
        check_uipi(RidQuery::AccessDenied, RidQuery::Known(0x2000)),
        "UIPI_BLOCKED",
    );
}

#[test]
fn kill_switch_ignores_injected_events_and_trips_on_physical_takeover() {
    let config = KillSwitchConfig {
        mouse_deadband_px: 24,
        esc_window_ms: 450,
    };

    let mut mouse = KillSwitchState::new(config);
    assert!(!mouse.on_mouse(LLMHF_INJECTED_FLAG, 0, 0));
    assert!(!mouse.on_mouse(LLMHF_INJECTED_FLAG, 500, 500));
    assert!(!mouse.on_mouse(0, 100, 100), "first physical sample sets origin");
    assert!(!mouse.on_mouse(0, 123, 100), "23px stays inside 24px deadband");
    assert!(mouse.on_mouse(0, 124, 100), "24px trips kill-switch");
    assert!(mouse.is_triggered());

    let mut esc_fast = KillSwitchState::new(config);
    assert!(!esc_fast.on_keyboard(LLKHF_INJECTED_FLAG, VK_ESCAPE_CODE, true, 100));
    assert!(!esc_fast.on_keyboard(LLKHF_INJECTED_FLAG, VK_ESCAPE_CODE, true, 150));
    assert!(!esc_fast.on_keyboard(0, VK_ESCAPE_CODE, true, 200));
    assert!(!esc_fast.on_keyboard(0, VK_ESCAPE_CODE, false, 250), "key-up does not trip");
    assert!(esc_fast.on_keyboard(0, VK_ESCAPE_CODE, true, 650), "450ms exact boundary trips");

    let mut esc_slow = KillSwitchState::new(config);
    assert!(!esc_slow.on_keyboard(0, VK_ESCAPE_CODE, true, 200));
    assert!(!esc_slow.on_keyboard(0, VK_ESCAPE_CODE, true, 651), "451ms resets window");
    assert!(esc_slow.on_keyboard(0, VK_ESCAPE_CODE, true, 900));

    let mut pause = KillSwitchState::new(config);
    assert!(!pause.on_keyboard(LLKHF_INJECTED_FLAG, VK_PAUSE_CODE, true, 10));
    assert!(pause.on_keyboard(0, VK_PAUSE_CODE, true, 20));
}

#[test]
fn virtual_desktop_mapping_supports_negative_multimonitor_origins() {
    assert_eq!(virtual_desktop_abs(0, 0, 0, 0, 1920, 1080).unwrap(), (0, 0));
    assert_eq!(
        virtual_desktop_abs(1919, 1079, 0, 0, 1920, 1080).unwrap(),
        (65_535, 65_535)
    );
    assert_eq!(
        virtual_desktop_abs(-1920, -1080, -1920, -1080, 3840, 2160).unwrap(),
        (0, 0)
    );
    let (mid_x, mid_y) = virtual_desktop_abs(0, 0, -1920, 0, 3840, 1080).unwrap();
    assert!((mid_x - 32_776).abs() <= 1, "got {mid_x}");
    assert_eq!(mid_y, 0);
    assert_eq!(virtual_desktop_abs(10, 20, 10, 20, 1, 1).unwrap(), (0, 0));
    rejected(virtual_desktop_abs(0, 0, 0, 0, 0, 1080), "OPERATION_FAILED");
}

#[test]
fn validation_checks_post_click_drag_scroll_and_class_matching() {
    let post = validate_post_click(&PostClickOptions {
        window_handle: "0x42".to_owned(),
        process_id: 7.0,
        x: 10.0,
        y: 20.0,
        button: "left".to_owned(),
        allowed_window_classes: Some(vec!["DshUiaOwnedTestWindow".to_owned()]),
    })
    .unwrap();
    assert_eq!(post.handle, 0x42);
    assert!(class_allowed("dshuiaownedtestwindow", post.allowed_window_classes.as_deref().unwrap()));
    assert!(!class_allowed("OtherClass", post.allowed_window_classes.as_deref().unwrap()));
    rejected(
        validate_post_click(&PostClickOptions {
            window_handle: "0x42".to_owned(),
            process_id: 7.0,
            x: 10.0,
            y: 20.0,
            button: "middle".to_owned(),
            allowed_window_classes: None,
        }),
        "INVALID_ARGUMENT",
    );
    rejected(
        validate_pointer_drag(&PointerDragOptions {
            window_handle: "0x1".to_owned(),
            process_id: 1.0,
            from_x: 0.0,
            from_y: 0.0,
            to_x: 10.0,
            to_y: 10.0,
            button: "left".to_owned(),
            steps: Some(0.0),
            kill_switch: None,
        }),
        "INVALID_ARGUMENT",
    );
    rejected(
        validate_pointer_scroll(&PointerScrollOptions {
            window_handle: "0x1".to_owned(),
            process_id: 1.0,
            x: 0.0,
            y: 0.0,
            direction: "diagonal".to_owned(),
            amount: 1.0,
            kill_switch: None,
        }),
        "INVALID_ARGUMENT",
    );
    assert_eq!(interpolate_point((0, 0), (100, 50), 5, 10), (50, 25));
    assert_eq!(physical_to_logical(150, 144), 100);
    assert_eq!(physical_to_logical(-150, 144), -100);
    assert_eq!(lparam_xy(12, 34), (34isize << 16) | 12isize);
}
