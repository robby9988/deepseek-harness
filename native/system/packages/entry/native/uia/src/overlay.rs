//! Portable overlay theme tokens, validation, and premultiplied-BGRA frame rasterization.

#[cfg(not(test))]
use napi_derive::napi;

pub(crate) const MIN_COORD: i32 = -32_768;
pub(crate) const MAX_COORD: i32 = 32_768;
pub(crate) const MAX_DIMENSION: u32 = 16_384;
pub(crate) const MAX_LABEL_CHARS: usize = 120;
pub(crate) const FRAME_THICKNESS: u32 = 2;
pub(crate) const PILL_HEIGHT: u32 = 24;
pub(crate) const PILL_PADDING_X: u32 = 8;

/// Day (Klein Blue) and Night (Mecha Red) opaque BGRA palettes for the capture-excluded HUD.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OverlayTheme {
    Day,
    Night,
}

/// Complete opaque BGRA color set for one overlay theme.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OverlayPalette {
    pub accent: [u8; 4],
    pub pill_bg: [u8; 4],
    pub pill_text: [u8; 4],
}

impl OverlayTheme {
    /// Parses `day` or `night`; rejects any other string.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "day" => Some(Self::Day),
            "night" => Some(Self::Night),
            _ => None,
        }
    }

    /// Returns the opaque BGRA palette for this theme.
    pub fn palette(self) -> OverlayPalette {
        match self {
            // Klein Blue #002FA7, Ivory #F7F5EE, Ink #14171F.
            Self::Day => OverlayPalette {
                accent: [0xA7, 0x2F, 0x00, 0xFF],
                pill_bg: [0xEE, 0xF5, 0xF7, 0xFF],
                pill_text: [0x1F, 0x17, 0x14, 0xFF],
            },
            // Mecha Red #E62E2D, Graphite #16181D, Crisp White #F2F4F8.
            Self::Night => OverlayPalette {
                accent: [0x2D, 0x2E, 0xE6, 0xFF],
                pill_bg: [0x1D, 0x18, 0x16, 0xFF],
                pill_text: [0xF8, 0xF4, 0xF2, 0xFF],
            },
        }
    }
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct OverlayFailure {
    pub code: String,
    pub message: String,
}

pub(crate) type OverlayResult<T> = Result<T, OverlayFailure>;

pub(crate) fn failure(code: &str, message: impl Into<String>) -> OverlayFailure {
    OverlayFailure {
        code: format!("OVERLAY_{code}"),
        message: message.into(),
    }
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct OverlayTargetOptions {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub theme: String,
    pub label: Option<String>,
    pub crosshair_x: Option<f64>,
    pub crosshair_y: Option<f64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct OverlayTargetRequest {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub theme: OverlayTheme,
    pub label: Option<String>,
    pub crosshair_x: Option<i32>,
    pub crosshair_y: Option<i32>,
}

fn signed_integer(value: f64, min: i32, max: i32, field: &str) -> OverlayResult<i32> {
    if !value.is_finite() || value.fract() != 0.0 || value < min as f64 || value > max as f64 {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("{field} must be an integer between {min} and {max}."),
        ));
    }
    Ok(value as i32)
}

fn unsigned_integer(value: f64, min: u32, max: u32, field: &str) -> OverlayResult<u32> {
    if !value.is_finite() || value.fract() != 0.0 || value < min as f64 || value > max as f64 {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("{field} must be an integer between {min} and {max}."),
        ));
    }
    Ok(value as u32)
}

/// Validates a session or status-pill label: at most 120 Unicode scalar values, no NUL bytes.
pub(crate) fn validate_label(label: &str, field: &str) -> OverlayResult<String> {
    if label.contains('\0') {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("{field} must not contain NUL bytes."),
        ));
    }
    if label.chars().count() > MAX_LABEL_CHARS {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("{field} must contain at most {MAX_LABEL_CHARS} characters."),
        ));
    }
    Ok(label.to_owned())
}

/// Validates physical screen bounds, theme, optional label, and optional crosshair coordinates.
pub(crate) fn validate_target(options: &OverlayTargetOptions) -> OverlayResult<OverlayTargetRequest> {
    let theme = OverlayTheme::parse(&options.theme)
        .ok_or_else(|| failure("INVALID_ARGUMENT", "theme must be day or night."))?;
    let label = options
        .label
        .as_deref()
        .map(|text| validate_label(text, "label"))
        .transpose()?;
    let crosshair_x = options
        .crosshair_x
        .map(|value| signed_integer(value, MIN_COORD, MAX_COORD, "crosshairX"))
        .transpose()?;
    let crosshair_y = options
        .crosshair_y
        .map(|value| signed_integer(value, MIN_COORD, MAX_COORD, "crosshairY"))
        .transpose()?;
    Ok(OverlayTargetRequest {
        left: signed_integer(options.left, MIN_COORD, MAX_COORD, "left")?,
        top: signed_integer(options.top, MIN_COORD, MAX_COORD, "top")?,
        width: unsigned_integer(options.width, 1, MAX_DIMENSION, "width")?,
        height: unsigned_integer(options.height, 1, MAX_DIMENSION, "height")?,
        theme,
        label,
        crosshair_x,
        crosshair_y,
    })
}

/// Pill rectangle inside the overlay bitmap coordinates.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PillRect {
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
}

fn fill_rect(
    pixels: &mut [u8],
    stride_width: u32,
    buffer_height: u32,
    left: u32,
    top: u32,
    width: u32,
    height: u32,
    color: [u8; 4],
) {
    let x1 = left.saturating_add(width).min(stride_width);
    let y1 = top.saturating_add(height).min(buffer_height);
    for y in top.min(buffer_height)..y1 {
        let start = (y as usize * stride_width as usize + left.min(stride_width) as usize) * 4;
        let end = (y as usize * stride_width as usize + x1 as usize) * 4;
        if let Some(row) = pixels.get_mut(start..end) {
            for pixel in row.chunks_exact_mut(4) {
                pixel.copy_from_slice(&color);
            }
        }
    }
}

/// Renders the opaque frame, optional crosshair lines, and bordered status pill background into BGRA pixels.
///
/// The returned `PillRect` identifies the interior pill box where the Win32 renderer composites antialiased text
/// while keeping alpha at `0xFF`.
pub(crate) fn render_overlay_chrome(
    pixels: &mut [u8],
    request: &OverlayTargetRequest,
    has_label: bool,
    desired_pill_width: u32,
) -> Option<PillRect> {
    let width = request.width;
    let height = request.height;
    let palette = request.theme.palette();
    pixels.fill(0);

    // 2px opaque target frame.
    let thickness = FRAME_THICKNESS.min(width).min(height);
    fill_rect(pixels, width, height, 0, 0, width, thickness, palette.accent);
    fill_rect(
        pixels,
        width,
        height,
        0,
        height - thickness,
        width,
        thickness,
        palette.accent,
    );
    fill_rect(pixels, width, height, 0, 0, thickness, height, palette.accent);
    fill_rect(
        pixels,
        width,
        height,
        width - thickness,
        0,
        thickness,
        height,
        palette.accent,
    );

    // Optional 1px crosshair lines mapped from physical screen space into bitmap coordinates.
    if let Some(cx) = request.crosshair_x {
        let local_x = i64::from(cx) - i64::from(request.left);
        if local_x >= 0 && local_x < i64::from(width) {
            fill_rect(pixels, width, height, local_x as u32, 0, 1, height, palette.accent);
        }
    }
    if let Some(cy) = request.crosshair_y {
        let local_y = i64::from(cy) - i64::from(request.top);
        if local_y >= 0 && local_y < i64::from(height) {
            fill_rect(pixels, width, height, 0, local_y as u32, width, 1, palette.accent);
        }
    }

    if !has_label || width < 16 || height < 12 {
        return None;
    }
    let pill_left = FRAME_THICKNESS.saturating_add(2).min(width.saturating_sub(1));
    let pill_top = FRAME_THICKNESS.saturating_add(2).min(height.saturating_sub(1));
    let max_pill_width = width.saturating_sub(pill_left + FRAME_THICKNESS);
    let max_pill_height = height.saturating_sub(pill_top + FRAME_THICKNESS);
    if max_pill_width < 8 || max_pill_height < 8 {
        return None;
    }
    let pill_width = desired_pill_width.max(24).min(max_pill_width);
    let pill_height = PILL_HEIGHT.min(max_pill_height);
    fill_rect(
        pixels,
        width,
        height,
        pill_left,
        pill_top,
        pill_width,
        pill_height,
        palette.accent,
    );
    if pill_width > 2 && pill_height > 2 {
        fill_rect(
            pixels,
            width,
            height,
            pill_left + 1,
            pill_top + 1,
            pill_width - 2,
            pill_height - 2,
            palette.pill_bg,
        );
    }
    Some(PillRect {
        left: pill_left,
        top: pill_top,
        width: pill_width,
        height: pill_height,
    })
}
