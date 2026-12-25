//! Portable input validation, virtual-key table, UIPI policy, and physical kill-switch state machine.

#[cfg(not(test))]
use napi_derive::napi;

pub(crate) const MAX_COORD: i32 = i32::MAX;
pub(crate) const MAX_KEYS: usize = 8;
pub(crate) const MAX_TEXT_CHARS: usize = 32_768;
pub(crate) const MAX_STEP_DELAY_MS: u32 = 1_000;
pub(crate) const MAX_DRAG_STEPS: u32 = 200;
pub(crate) const DEFAULT_DRAG_STEPS: u32 = 10;
pub(crate) const MAX_SCROLL_AMOUNT: u32 = 100;
pub(crate) const MAX_ALLOWED_CLASSES: usize = 64;
pub(crate) const MAX_CLASS_NAME_CHARS: usize = 256;
pub(crate) const DEFAULT_MOUSE_DEADBAND_PX: i64 = 24;
pub(crate) const MIN_MOUSE_DEADBAND_PX: u32 = 4;
pub(crate) const MAX_MOUSE_DEADBAND_PX: u32 = 256;
pub(crate) const DEFAULT_ESC_WINDOW_MS: u64 = 450;
pub(crate) const MIN_ESC_WINDOW_MS: u32 = 100;
pub(crate) const MAX_ESC_WINDOW_MS: u32 = 2_000;

/// Win32 low-level hook injected-event flags.
pub(crate) const LLMHF_INJECTED_FLAG: u32 = 0x0000_0001;
pub(crate) const LLKHF_INJECTED_FLAG: u32 = 0x0000_0010;
/// Win32 virtual-key codes inspected directly by the kill-switch state machine.
pub(crate) const VK_ESCAPE_CODE: u32 = 0x1B;
pub(crate) const VK_PAUSE_CODE: u32 = 0x13;

/// Process mandatory integrity level mapped from its token SID RID.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntegrityLevel {
    Untrusted,
    Low,
    Medium,
    High,
    System,
    Unknown,
}

impl IntegrityLevel {
    /// Wire name returned to JavaScript callers.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Untrusted => "untrusted",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::System => "system",
            Self::Unknown => "unknown",
        }
    }
}

/// Maps a mandatory-integrity-label RID to its named integrity tier.
pub(crate) fn integrity_level_from_rid(rid: u32) -> IntegrityLevel {
    if rid < 0x1000 {
        IntegrityLevel::Untrusted
    } else if rid < 0x2000 {
        IntegrityLevel::Low
    } else if rid < 0x3000 {
        IntegrityLevel::Medium
    } else if rid < 0x4000 {
        IntegrityLevel::High
    } else {
        IntegrityLevel::System
    }
}

/// Outcome of querying a process's mandatory integrity RID.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RidQuery {
    Known(u32),
    AccessDenied,
    Unavailable,
}

/// Fail-closed UIPI check: input is allowed only when both RIDs are known and `target <= self`.
pub(crate) fn check_uipi(self_rid: RidQuery, target_rid: RidQuery) -> InputResult<()> {
    match (self_rid, target_rid) {
        (RidQuery::Known(self_level), RidQuery::Known(target_level))
            if target_level <= self_level =>
        {
            Ok(())
        }
        (RidQuery::Known(self_level), RidQuery::Known(target_level)) => Err(failure(
            "UIPI_BLOCKED",
            format!(
                "Target integrity level ({}) exceeds caller integrity level ({}).",
                integrity_level_from_rid(target_level).as_str(),
                integrity_level_from_rid(self_level).as_str()
            ),
        )),
        (_, RidQuery::AccessDenied) => Err(failure(
            "UIPI_BLOCKED",
            "Target process integrity could not be inspected (access denied); refusing input.",
        )),
        _ => Err(failure(
            "UIPI_BLOCKED",
            "Process integrity level could not be verified; refusing input.",
        )),
    }
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct InputFailure {
    pub code: String,
    pub message: String,
}

pub(crate) type InputResult<T> = Result<T, InputFailure>;

pub(crate) fn failure(code: &str, message: impl Into<String>) -> InputFailure {
    InputFailure {
        code: format!("INPUT_{code}"),
        message: message.into(),
    }
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug, Default)]
pub struct KillSwitchOptions {
    pub mouse_deadband_px: Option<f64>,
    pub esc_window_ms: Option<f64>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct PostClickOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub x: f64,
    pub y: f64,
    pub button: String,
    pub allowed_window_classes: Option<Vec<String>>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct PointerClickOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub x: f64,
    pub y: f64,
    pub button: String,
    pub click_count: Option<f64>,
    pub kill_switch: Option<KillSwitchOptions>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct PointerDragOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub from_x: f64,
    pub from_y: f64,
    pub to_x: f64,
    pub to_y: f64,
    pub button: String,
    pub steps: Option<f64>,
    pub kill_switch: Option<KillSwitchOptions>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct PointerScrollOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub x: f64,
    pub y: f64,
    pub direction: String,
    pub amount: f64,
    pub kill_switch: Option<KillSwitchOptions>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct KeyComboOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub keys: Vec<String>,
    pub kill_switch: Option<KillSwitchOptions>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct TypeTextOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub text: String,
    pub step_delay_ms: Option<f64>,
    pub kill_switch: Option<KillSwitchOptions>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct KeySpec {
    pub vk: u16,
    pub extended: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct KillSwitchConfig {
    pub mouse_deadband_px: i64,
    pub esc_window_ms: u64,
}

impl Default for KillSwitchConfig {
    fn default() -> Self {
        Self {
            mouse_deadband_px: DEFAULT_MOUSE_DEADBAND_PX,
            esc_window_ms: DEFAULT_ESC_WINDOW_MS,
        }
    }
}

/// Pure low-level hook state machine detecting genuine physical user takeover.
#[derive(Clone, Debug)]
pub(crate) struct KillSwitchState {
    config: KillSwitchConfig,
    mouse_origin: Option<(i64, i64)>,
    last_esc_ms: Option<u64>,
    triggered: bool,
}

impl KillSwitchState {
    pub fn new(config: KillSwitchConfig) -> Self {
        Self {
            config,
            mouse_origin: None,
            last_esc_ms: None,
            triggered: false,
        }
    }

    /// Processes a `WH_MOUSE_LL` sample; injected events are ignored so agent motion never self-aborts.
    pub fn on_mouse(&mut self, flags: u32, x: i32, y: i32) -> bool {
        if self.triggered || (flags & LLMHF_INJECTED_FLAG) != 0 {
            return self.triggered;
        }
        let point = (i64::from(x), i64::from(y));
        match self.mouse_origin {
            None => self.mouse_origin = Some(point),
            Some((ox, oy)) => {
                let dx = point.0 - ox;
                let dy = point.1 - oy;
                let deadband = self.config.mouse_deadband_px;
                if dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy))
                    >= deadband.saturating_mul(deadband)
                {
                    self.triggered = true;
                }
            }
        }
        self.triggered
    }

    /// Processes a `WH_KEYBOARD_LL` event; physical `Pause` or two physical `Esc` presses within the window abort.
    pub fn on_keyboard(&mut self, flags: u32, vk: u32, is_down: bool, now_ms: u64) -> bool {
        if self.triggered || !is_down || (flags & LLKHF_INJECTED_FLAG) != 0 {
            return self.triggered;
        }
        if vk == VK_PAUSE_CODE {
            self.triggered = true;
            return true;
        }
        if vk == VK_ESCAPE_CODE {
            if self
                .last_esc_ms
                .is_some_and(|prev| now_ms.saturating_sub(prev) <= self.config.esc_window_ms)
            {
                self.triggered = true;
            } else {
                self.last_esc_ms = Some(now_ms);
            }
        }
        self.triggered
    }

    #[cfg(test)]
    pub fn is_triggered(&self) -> bool {
        self.triggered
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PostClickRequest {
    pub handle: usize,
    pub process_id: u32,
    pub x: i32,
    pub y: i32,
    pub button: MouseButton,
    pub allowed_window_classes: Option<Vec<String>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PointerClickRequest {
    pub handle: usize,
    pub process_id: u32,
    pub x: i32,
    pub y: i32,
    pub button: MouseButton,
    pub click_count: u32,
    pub kill_switch: KillSwitchConfig,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PointerDragRequest {
    pub handle: usize,
    pub process_id: u32,
    pub from_x: i32,
    pub from_y: i32,
    pub to_x: i32,
    pub to_y: i32,
    pub button: MouseButton,
    pub steps: u32,
    pub kill_switch: KillSwitchConfig,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct PointerScrollRequest {
    pub handle: usize,
    pub process_id: u32,
    pub x: i32,
    pub y: i32,
    pub direction: ScrollDirection,
    pub amount: u32,
    pub kill_switch: KillSwitchConfig,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct KeyComboRequest {
    pub handle: usize,
    pub process_id: u32,
    pub keys: Vec<KeySpec>,
    pub kill_switch: KillSwitchConfig,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct TypeTextRequest {
    pub handle: usize,
    pub process_id: u32,
    pub units: Vec<u16>,
    pub step_delay_ms: u32,
    pub kill_switch: KillSwitchConfig,
}

fn integer(value: f64, min: u32, max: u32, field: &str) -> InputResult<u32> {
    if !value.is_finite() || value.fract() != 0.0 || value < min as f64 || value > max as f64 {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("{field} must be an integer between {min} and {max}."),
        ));
    }
    Ok(value as u32)
}

pub(crate) fn parse_handle(value: &str) -> InputResult<usize> {
    let (digits, radix, max_digits) = match value.strip_prefix("0x") {
        Some(digits) => (digits, 16, 16),
        None => (value, 10, 20),
    };
    if digits.is_empty()
        || digits.len() > max_digits
        || !digits.bytes().all(|byte| {
            if radix == 16 {
                byte.is_ascii_hexdigit()
            } else {
                byte.is_ascii_digit()
            }
        })
    {
        return Err(failure(
            "INVALID_ARGUMENT",
            "windowHandle must be a nonzero decimal or 0x hexadecimal pointer.",
        ));
    }
    usize::from_str_radix(digits, radix)
        .ok()
        .filter(|handle| *handle != 0)
        .ok_or_else(|| {
            failure(
                "INVALID_ARGUMENT",
                "windowHandle is outside the native pointer range.",
            )
        })
}

pub(crate) fn validate_process_id(value: f64) -> InputResult<u32> {
    integer(value, 1, u32::MAX, "processId")
}

fn validate_button(value: &str, allow_middle: bool) -> InputResult<MouseButton> {
    match value {
        "left" => Ok(MouseButton::Left),
        "right" => Ok(MouseButton::Right),
        "middle" if allow_middle => Ok(MouseButton::Middle),
        _ if allow_middle => Err(failure(
            "INVALID_ARGUMENT",
            "button must be left, right, or middle.",
        )),
        _ => Err(failure("INVALID_ARGUMENT", "button must be left or right.")),
    }
}

fn validate_direction(value: &str) -> InputResult<ScrollDirection> {
    match value {
        "up" => Ok(ScrollDirection::Up),
        "down" => Ok(ScrollDirection::Down),
        "left" => Ok(ScrollDirection::Left),
        "right" => Ok(ScrollDirection::Right),
        _ => Err(failure(
            "INVALID_ARGUMENT",
            "direction must be up, down, left, or right.",
        )),
    }
}

fn validate_kill_switch(options: Option<&KillSwitchOptions>) -> InputResult<KillSwitchConfig> {
    let Some(options) = options else {
        return Ok(KillSwitchConfig::default());
    };
    let mouse_deadband_px = match options.mouse_deadband_px {
        None => DEFAULT_MOUSE_DEADBAND_PX,
        Some(value) => i64::from(integer(
            value,
            MIN_MOUSE_DEADBAND_PX,
            MAX_MOUSE_DEADBAND_PX,
            "killSwitch.mouseDeadbandPx",
        )?),
    };
    let esc_window_ms = match options.esc_window_ms {
        None => DEFAULT_ESC_WINDOW_MS,
        Some(value) => u64::from(integer(
            value,
            MIN_ESC_WINDOW_MS,
            MAX_ESC_WINDOW_MS,
            "killSwitch.escWindowMs",
        )?),
    };
    Ok(KillSwitchConfig {
        mouse_deadband_px,
        esc_window_ms,
    })
}

fn validate_allowed_classes(classes: Option<&[String]>) -> InputResult<Option<Vec<String>>> {
    let Some(classes) = classes else {
        return Ok(None);
    };
    if classes.len() > MAX_ALLOWED_CLASSES {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("allowedWindowClasses accepts at most {MAX_ALLOWED_CLASSES} entries."),
        ));
    }
    for entry in classes {
        if entry.is_empty()
            || entry.chars().count() > MAX_CLASS_NAME_CHARS
            || entry.contains('\0')
        {
            return Err(failure(
                "INVALID_ARGUMENT",
                "allowedWindowClasses entries must be non-empty strings without NUL bytes.",
            ));
        }
    }
    Ok(Some(classes.to_vec()))
}

/// Parses a single key name against the closed virtual-key table.
pub(crate) fn parse_vk(name: &str) -> InputResult<KeySpec> {
    let normalized = name.to_ascii_lowercase();
    let spec = match normalized.as_str() {
        "ctrl" => KeySpec {
            vk: 0x11,
            extended: false,
        },
        "alt" => KeySpec {
            vk: 0x12,
            extended: false,
        },
        "shift" => KeySpec {
            vk: 0x10,
            extended: false,
        },
        "win" => KeySpec {
            vk: 0x5B,
            extended: true,
        },
        "enter" => KeySpec {
            vk: 0x0D,
            extended: false,
        },
        "tab" => KeySpec {
            vk: 0x09,
            extended: false,
        },
        "esc" => KeySpec {
            vk: 0x1B,
            extended: false,
        },
        "backspace" => KeySpec {
            vk: 0x08,
            extended: false,
        },
        "delete" => KeySpec {
            vk: 0x2E,
            extended: true,
        },
        "space" => KeySpec {
            vk: 0x20,
            extended: false,
        },
        "up" => KeySpec {
            vk: 0x26,
            extended: true,
        },
        "down" => KeySpec {
            vk: 0x28,
            extended: true,
        },
        "left" => KeySpec {
            vk: 0x25,
            extended: true,
        },
        "right" => KeySpec {
            vk: 0x27,
            extended: true,
        },
        "home" => KeySpec {
            vk: 0x24,
            extended: true,
        },
        "end" => KeySpec {
            vk: 0x23,
            extended: true,
        },
        "pageup" => KeySpec {
            vk: 0x21,
            extended: true,
        },
        "pagedown" => KeySpec {
            vk: 0x22,
            extended: true,
        },
        "f1" => KeySpec {
            vk: 0x70,
            extended: false,
        },
        "f2" => KeySpec {
            vk: 0x71,
            extended: false,
        },
        "f3" => KeySpec {
            vk: 0x72,
            extended: false,
        },
        "f4" => KeySpec {
            vk: 0x73,
            extended: false,
        },
        "f5" => KeySpec {
            vk: 0x74,
            extended: false,
        },
        "f6" => KeySpec {
            vk: 0x75,
            extended: false,
        },
        "f7" => KeySpec {
            vk: 0x76,
            extended: false,
        },
        "f8" => KeySpec {
            vk: 0x77,
            extended: false,
        },
        "f9" => KeySpec {
            vk: 0x78,
            extended: false,
        },
        "f10" => KeySpec {
            vk: 0x79,
            extended: false,
        },
        "f11" => KeySpec {
            vk: 0x7A,
            extended: false,
        },
        "f12" => KeySpec {
            vk: 0x7B,
            extended: false,
        },
        other if other.len() == 1 => {
            let byte = other.as_bytes()[0];
            if byte.is_ascii_lowercase() {
                KeySpec {
                    vk: u16::from(byte.to_ascii_uppercase()),
                    extended: false,
                }
            } else if byte.is_ascii_digit() {
                KeySpec {
                    vk: u16::from(byte),
                    extended: false,
                }
            } else {
                return Err(failure(
                    "INVALID_ARGUMENT",
                    format!("Unsupported key name: {name}."),
                ));
            }
        }
        _ => {
            return Err(failure(
                "INVALID_ARGUMENT",
                format!("Unsupported key name: {name}."),
            ));
        }
    };
    Ok(spec)
}

/// Validates and encodes text into UTF-16 code units for `KEYEVENTF_UNICODE`.
pub(crate) fn encode_unicode_units(text: &str) -> InputResult<Vec<u16>> {
    if text.contains('\0') {
        return Err(failure("INVALID_ARGUMENT", "text must not contain NUL."));
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("text must contain at most {MAX_TEXT_CHARS} characters."),
        ));
    }
    Ok(text.encode_utf16().collect())
}

pub(crate) fn validate_post_click(options: &PostClickOptions) -> InputResult<PostClickRequest> {
    Ok(PostClickRequest {
        handle: parse_handle(&options.window_handle)?,
        process_id: validate_process_id(options.process_id)?,
        x: integer(options.x, 0, MAX_COORD as u32, "x")? as i32,
        y: integer(options.y, 0, MAX_COORD as u32, "y")? as i32,
        button: validate_button(&options.button, false)?,
        allowed_window_classes: validate_allowed_classes(options.allowed_window_classes.as_deref())?,
    })
}

pub(crate) fn validate_pointer_click(
    options: &PointerClickOptions,
) -> InputResult<PointerClickRequest> {
    let click_count = match options.click_count {
        None => 1,
        Some(value) => integer(value, 1, 2, "clickCount")?,
    };
    Ok(PointerClickRequest {
        handle: parse_handle(&options.window_handle)?,
        process_id: validate_process_id(options.process_id)?,
        x: integer(options.x, 0, MAX_COORD as u32, "x")? as i32,
        y: integer(options.y, 0, MAX_COORD as u32, "y")? as i32,
        button: validate_button(&options.button, true)?,
        click_count,
        kill_switch: validate_kill_switch(options.kill_switch.as_ref())?,
    })
}

pub(crate) fn validate_pointer_drag(
    options: &PointerDragOptions,
) -> InputResult<PointerDragRequest> {
    let steps = match options.steps {
        None => DEFAULT_DRAG_STEPS,
        Some(value) => integer(value, 1, MAX_DRAG_STEPS, "steps")?,
    };
    Ok(PointerDragRequest {
        handle: parse_handle(&options.window_handle)?,
        process_id: validate_process_id(options.process_id)?,
        from_x: integer(options.from_x, 0, MAX_COORD as u32, "fromX")? as i32,
        from_y: integer(options.from_y, 0, MAX_COORD as u32, "fromY")? as i32,
        to_x: integer(options.to_x, 0, MAX_COORD as u32, "toX")? as i32,
        to_y: integer(options.to_y, 0, MAX_COORD as u32, "toY")? as i32,
        button: validate_button(&options.button, true)?,
        steps,
        kill_switch: validate_kill_switch(options.kill_switch.as_ref())?,
    })
}

pub(crate) fn validate_pointer_scroll(
    options: &PointerScrollOptions,
) -> InputResult<PointerScrollRequest> {
    Ok(PointerScrollRequest {
        handle: parse_handle(&options.window_handle)?,
        process_id: validate_process_id(options.process_id)?,
        x: integer(options.x, 0, MAX_COORD as u32, "x")? as i32,
        y: integer(options.y, 0, MAX_COORD as u32, "y")? as i32,
        direction: validate_direction(&options.direction)?,
        amount: integer(options.amount, 1, MAX_SCROLL_AMOUNT, "amount")?,
        kill_switch: validate_kill_switch(options.kill_switch.as_ref())?,
    })
}

pub(crate) fn validate_key_combo(options: &KeyComboOptions) -> InputResult<KeyComboRequest> {
    if options.keys.is_empty() || options.keys.len() > MAX_KEYS {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("keys must contain between 1 and {MAX_KEYS} key names."),
        ));
    }
    let keys = options
        .keys
        .iter()
        .map(|key| parse_vk(key))
        .collect::<InputResult<Vec<_>>>()?;
    Ok(KeyComboRequest {
        handle: parse_handle(&options.window_handle)?,
        process_id: validate_process_id(options.process_id)?,
        keys,
        kill_switch: validate_kill_switch(options.kill_switch.as_ref())?,
    })
}

pub(crate) fn validate_type_text(options: &TypeTextOptions) -> InputResult<TypeTextRequest> {
    let step_delay_ms = match options.step_delay_ms {
        None => 0,
        Some(value) => integer(value, 0, MAX_STEP_DELAY_MS, "stepDelayMs")?,
    };
    Ok(TypeTextRequest {
        handle: parse_handle(&options.window_handle)?,
        process_id: validate_process_id(options.process_id)?,
        units: encode_unicode_units(&options.text)?,
        step_delay_ms,
        kill_switch: validate_kill_switch(options.kill_switch.as_ref())?,
    })
}

/// Converts a physical screen point onto `SendInput`'s `0..=65535` virtual desktop space.
pub(crate) fn virtual_desktop_abs(
    x: i32,
    y: i32,
    vx: i32,
    vy: i32,
    vw: i32,
    vh: i32,
) -> InputResult<(i32, i32)> {
    if vw <= 0 || vh <= 0 {
        return Err(failure(
            "OPERATION_FAILED",
            "Windows reported an empty virtual desktop.",
        ));
    }
    let map = |coord: i32, origin: i32, span: i32| -> i32 {
        if span == 1 {
            return 0;
        }
        let max_index = i64::from(span) - 1;
        let scaled = ((i64::from(coord) - i64::from(origin)) * 65_535 + max_index / 2) / max_index;
        scaled.clamp(0, 65_535) as i32
    };
    Ok((map(x, vx, vw), map(y, vy, vh)))
}

/// Inverse of [`crate::windows::physical`] for fallback coordinate conversion when thread DPI switching is unavailable.
pub(crate) fn physical_to_logical(value: i32, dpi: u32) -> i32 {
    if dpi == 0 || dpi == 96 {
        return value;
    }
    let numerator = i64::from(value) * 96;
    let half = i64::from(dpi) / 2;
    let rounded = if numerator >= 0 {
        (numerator + half) / i64::from(dpi)
    } else {
        (numerator - half) / i64::from(dpi)
    };
    i32::try_from(rounded).unwrap_or(if rounded < 0 { i32::MIN } else { i32::MAX })
}

/// Packs signed client coordinates into a Win32 mouse message `lParam`.
pub(crate) fn lparam_xy(x: i32, y: i32) -> isize {
    let low = (x as u16) as usize;
    let high = ((y as u16) as usize) << 16;
    (low | high) as isize
}

/// Linearly interpolates step `step` in `1..=total_steps` between drag endpoints.
pub(crate) fn interpolate_point(
    from: (i32, i32),
    to: (i32, i32),
    step: u32,
    total_steps: u32,
) -> (i32, i32) {
    let total = i64::from(total_steps.max(1));
    let current = i64::from(step.min(total_steps.max(1)));
    let lerp = |start: i32, end: i32| -> i32 {
        (i64::from(start) + ((i64::from(end) - i64::from(start)) * current) / total) as i32
    };
    (lerp(from.0, to.0), lerp(from.1, to.1))
}

/// Returns true when `window_class` matches any entry in `allowed` case-insensitively.
pub(crate) fn class_allowed(window_class: &str, allowed: &[String]) -> bool {
    let target = window_class.to_lowercase();
    allowed.iter().any(|entry| entry.to_lowercase() == target)
}
