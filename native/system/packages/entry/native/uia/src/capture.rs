//! Capture input validation and bounded pixel/PNG operations, independent of Windows.

#[cfg(not(test))]
use napi_derive::napi;
use std::time::{Duration, Instant};

use crate::burst::{
    BurstConfig, BurstLayout, DEFAULT_MAX_ALIGNED_HAMMING, DEFAULT_MAX_KEYFRAMES,
    DEFAULT_MIN_DIRTY_RATIO, DEFAULT_MIN_KEYFRAME_GAP_MS, SeamContinuity,
};
use crate::som::{self, SomBadge, SomTheme};

pub(crate) const MAX_DIMENSION: u32 = 16_384;
pub(crate) const MAX_PIXELS: u32 = 67_108_864;
pub(crate) const MAX_IMAGE_BYTES: u32 = 16_777_216;
pub(crate) const MAX_TIMEOUT_MS: u32 = 300_000;
/// Most mask rectangles or badges accepted per capture.
pub(crate) const MAX_OVERLAYS: u32 = 256;

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct CaptureRegionInput {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct CaptureOptions {
    pub window_handle: String,
    pub process_id: f64,
    pub region: Option<CaptureRegionInput>,
    pub max_frame_pixels: f64,
    pub max_image_pixels: f64,
    pub max_dimension: f64,
    pub max_image_bytes: f64,
    pub timeout_ms: f64,
    /// Window-relative pixel rectangles painted `#0B0D11` before any badge or encoding.
    pub mask_rects: Option<Vec<CaptureRegionInput>>,
    /// Numbered marks drawn after masking, anchored to window-relative rectangles.
    pub som_badges: Option<Vec<SomBadgeInput>>,
    /// `day` (Klein Blue) or `night` (Mecha Red) badge accents; `day` when absent.
    pub som_theme: Option<String>,
    /// Most badges to draw, `0..=40`; 40 when absent.
    pub som_max_badges: Option<f64>,
}

/// One numbered Set-of-Mark badge in source-frame pixels.
#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct SomBadgeInput {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub label: String,
}

/// Observation window and fusion inputs of one multi-frame burst.
#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct BurstOptions {
    pub window_handle: String,
    pub process_id: f64,
    /** Longest observation, including the wait for the first frame. */
    pub max_observe_ms: f64,
    /** Silence after the last meaningful change that ends the observation early. */
    pub quiet_ms: f64,
    pub max_frame_pixels: f64,
    pub max_image_pixels: f64,
    pub max_dimension: f64,
    pub max_image_bytes: f64,
    /** 16 lowercase hex digits of the previous segment's `endHash`; absent starts a new segment. */
    pub prev_end_hash: Option<String>,
    /** Minimum gap between retained intermediate keyframes, `0..=60000` ms. */
    pub min_keyframe_gap_ms: Option<f64>,
    /** Maximum keyframes retained including endpoints, `1..=32`. */
    pub max_keyframes: Option<f64>,
    /** Minimum dirty tile fraction `0..=1`; scaled to `0..=100` percentage for fusion. */
    pub min_dirty_ratio: Option<f64>,
    /** Maximum dHash Hamming distance treated as aligned with `prevEndHash`, `0..=64`. */
    pub max_aligned_hamming: Option<f64>,
    /** Whether the caller still retains the previous segment's anchor; defaults to `prevEndHash` presence. */
    pub has_previous_anchor: Option<bool>,
    pub mask_rects: Option<Vec<CaptureRegionInput>>,
    pub som_badges: Option<Vec<SomBadgeInput>>,
    pub som_theme: Option<String>,
    pub som_max_badges: Option<f64>,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CaptureRegion {
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct CaptureFailure {
    pub code: String,
    pub message: String,
}

pub(crate) type CaptureResult<T> = Result<T, CaptureFailure>;

pub(crate) fn failure(code: &str, message: impl Into<String>) -> CaptureFailure {
    CaptureFailure {
        code: format!("CAPTURE_{code}"),
        message: message.into(),
    }
}

/**
 * Pixel overlays applied to the raw BGRA buffer before encoding. Rectangles are window-relative physical pixels,
 * the coordinate space of UIA `windowBounds` and `sensitiveRects`; the capture maps them onto the frame.
 */
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Overlays {
    pub masks: Vec<CaptureRegion>,
    pub badges: Vec<SomBadge>,
    pub theme: SomTheme,
    pub max_badges: u32,
}

impl Overlays {
    pub fn has_masks(&self) -> bool {
        !self.masks.is_empty()
    }

    pub fn is_empty(&self) -> bool {
        self.masks.is_empty() && self.badges.is_empty()
    }

    /// Masks and badges are source-frame rectangles; cropping keeps only the parts inside `region`, in its coordinates.
    pub fn shifted(&self, region: &CaptureRegion) -> Self {
        let shift = |source: &CaptureRegion| -> Option<CaptureRegion> {
            let (left, top) = (i64::from(region.left), i64::from(region.top));
            let right_bound = i64::from(region.left) + i64::from(region.width);
            let bottom_bound = i64::from(region.top) + i64::from(region.height);
            let left_bound = i64::from(source.left).max(left);
            let top_bound = i64::from(source.top).max(top);
            let right = (i64::from(source.left) + i64::from(source.width)).min(right_bound);
            let bottom = (i64::from(source.top) + i64::from(source.height)).min(bottom_bound);
            let width = u32::try_from(right - left_bound).ok()?;
            let height = u32::try_from(bottom - top_bound).ok()?;
            (width > 0 && height > 0).then_some(CaptureRegion {
                left: u32::try_from(left_bound - left).ok()?,
                top: u32::try_from(top_bound - top).ok()?,
                width,
                height,
            })
        };
        Self {
            masks: self.masks.iter().filter_map(|region| shift(region)).collect(),
            badges: self
                .badges
                .iter()
                .filter_map(|badge| {
                    shift(&badge.rect).map(|rect| SomBadge {
                        rect,
                        label: badge.label.clone(),
                    })
                })
                .collect(),
            theme: self.theme,
            max_badges: self.max_badges,
        }
    }

    /** Masks first so no badge is erased; badges then add only opaque accent and white pixels. */
    pub fn paint(&self, pixels: &mut [u8], width: u32, height: u32) {
        if !self.masks.is_empty() {
            som::apply_bgra_masks(pixels, width, height, &self.masks);
        }
        if !self.badges.is_empty() && self.max_badges > 0 {
            som::draw_sparse_som(pixels, width, height, &self.badges, self.theme, self.max_badges);
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct CaptureRequest {
    pub handle: usize,
    pub process_id: u32,
    pub region: Option<CaptureRegion>,
    pub max_frame_pixels: u32,
    pub max_image_pixels: u32,
    pub max_dimension: u32,
    pub max_image_bytes: u32,
    pub timeout_ms: u32,
    pub overlays: Overlays,
}

/** A burst observation; `quiet_ms` is strictly shorter than `max_observe_ms`. */
#[derive(Clone, Debug)]
pub(crate) struct BurstRequest {
    pub handle: usize,
    pub process_id: u32,
    pub max_observe_ms: u32,
    pub quiet_ms: u32,
    pub max_frame_pixels: u32,
    pub max_image_pixels: u32,
    pub max_dimension: u32,
    pub max_image_bytes: u32,
    pub config: BurstConfig,
    pub has_previous_anchor: bool,
    pub overlays: Overlays,
}

#[derive(Debug)]
pub(crate) struct BurstImage {
    pub window_handle: String,
    pub process_id: u32,
    pub source_width: u32,
    pub source_height: u32,
    pub layout: BurstLayout,
    pub seam: SeamContinuity,
    pub dirty_pct: f32,
    pub dirty_boxes: Vec<CaptureRegion>,
    pub keyframes_captured: u32,
    pub keyframes_deduped: u32,
    pub quiet: bool,
    pub observed_ms: u64,
    pub end_hash: u64,
    pub anchor_width: u32,
    pub anchor_height: u32,
    pub png: Option<Vec<u8>>,
}

#[derive(Debug)]
pub(crate) struct CaptureImage {
    pub window_handle: String,
    pub process_id: u32,
    pub source_width: u32,
    pub source_height: u32,
    pub region: CaptureRegion,
    pub png: Vec<u8>,
}

fn integer(value: f64, min: u32, max: u32, field: &str) -> CaptureResult<u32> {
    if !value.is_finite() || value.fract() != 0.0 || value < min as f64 || value > max as f64 {
        return Err(failure(
            "INVALID_ARGUMENT",
            format!("{field} must be an integer between {min} and {max}."),
        ));
    }
    Ok(value as u32)
}

pub(crate) fn validate_options(options: &CaptureOptions) -> CaptureResult<CaptureRequest> {
    let (digits, radix, max_digits) = match options.window_handle.strip_prefix("0x") {
        Some(digits) => (digits, 16, 16),
        None => (options.window_handle.as_str(), 10, 20),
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
    let handle = usize::from_str_radix(digits, radix)
        .ok()
        .filter(|value| *value != 0)
        .ok_or_else(|| {
            failure(
                "INVALID_ARGUMENT",
                "windowHandle is outside the native pointer range.",
            )
        })?;
    let region = options
        .region
        .as_ref()
        .map(|region| {
            Ok(CaptureRegion {
                left: integer(region.left, 0, i32::MAX as u32, "region.left")?,
                top: integer(region.top, 0, i32::MAX as u32, "region.top")?,
                width: integer(region.width, 1, i32::MAX as u32, "region.width")?,
                height: integer(region.height, 1, i32::MAX as u32, "region.height")?,
            })
        })
        .transpose()?;
    Ok(CaptureRequest {
        handle,
        process_id: integer(options.process_id, 1, u32::MAX, "processId")?,
        region,
        max_frame_pixels: integer(options.max_frame_pixels, 1, MAX_PIXELS, "maxFramePixels")?,
        max_image_pixels: integer(options.max_image_pixels, 1, MAX_PIXELS, "maxImagePixels")?,
        max_dimension: integer(options.max_dimension, 1, MAX_DIMENSION, "maxDimension")?,
        max_image_bytes: integer(options.max_image_bytes, 1, MAX_IMAGE_BYTES, "maxImageBytes")?,
        timeout_ms: integer(options.timeout_ms, 1, MAX_TIMEOUT_MS, "timeoutMs")?,
        overlays: validate_overlays(
            options.mask_rects.as_deref(),
            options.som_badges.as_deref(),
            options.som_theme.as_deref(),
            options.som_max_badges,
        )?,
    })
}

fn source_region(region: &CaptureRegionInput, field: &str) -> CaptureResult<CaptureRegion> {
    Ok(CaptureRegion {
        left: integer(region.left, 0, i32::MAX as u32, field)?,
        top: integer(region.top, 0, i32::MAX as u32, field)?,
        width: integer(region.width, 1, i32::MAX as u32, field)?,
        height: integer(region.height, 1, i32::MAX as u32, field)?,
    })
}

/// Validates mask rectangles, badges, theme, and the badge cap; absent overlays paint nothing.
pub(crate) fn validate_overlays(
    masks: Option<&[CaptureRegionInput]>,
    badges: Option<&[SomBadgeInput]>,
    theme: Option<&str>,
    max_badges: Option<f64>,
) -> CaptureResult<Overlays> {
    let limit = MAX_OVERLAYS as usize;
    let masks = match masks {
        Some(masks) if masks.len() > limit => {
            return Err(failure(
                "INVALID_ARGUMENT",
                format!("maskRects accepts at most {MAX_OVERLAYS} rectangles."),
            ));
        }
        Some(masks) => masks
            .iter()
            .map(|region| source_region(region, "maskRects"))
            .collect::<CaptureResult<Vec<_>>>()?,
        None => Vec::new(),
    };
    let badges = match badges {
        Some(badges) if badges.len() > limit => {
            return Err(failure(
                "INVALID_ARGUMENT",
                format!("somBadges accepts at most {MAX_OVERLAYS} badges."),
            ));
        }
        Some(badges) => badges
            .iter()
            .map(|badge| {
                let label = badge.label.as_str();
                if badge.label.chars().count() > som::BADGE_MAX_LABEL_CHARS
                    || label.is_empty()
                    || !label.chars().all(|character| {
                        character.is_ascii_alphanumeric() || "+-.:%/".contains(character)
                    })
                {
                    return Err(failure(
                        "INVALID_ARGUMENT",
                        "somBadges labels use 1..4 ASCII letters, digits, or +-.:%/ characters.",
                    ));
                }
                Ok(SomBadge {
                    rect: source_region(
                        &CaptureRegionInput {
                            left: badge.left,
                            top: badge.top,
                            width: badge.width,
                            height: badge.height,
                        },
                        "somBadges",
                    )?,
                    label: badge.label.clone(),
                })
            })
            .collect::<CaptureResult<Vec<_>>>()?,
        None => Vec::new(),
    };
    let theme = match theme {
        None => SomTheme::Day,
        Some(theme) => SomTheme::parse(theme).ok_or_else(|| {
            failure(
                "INVALID_ARGUMENT",
                "somTheme must be day or night.",
            )
        })?,
    };
    let max_badges = match max_badges {
        None => som::DEFAULT_MAX_BADGES,
        Some(value) => integer(value, 0, som::MAX_BADGES_LIMIT, "somMaxBadges")?,
    };
    Ok(Overlays {
        masks,
        badges,
        theme,
        max_badges,
    })
}

pub(crate) fn parse_end_hash(value: &str) -> CaptureResult<u64> {
    if value.len() != 16 || !value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
        return Err(failure(
            "INVALID_ARGUMENT",
            "prevEndHash must be 16 lowercase hexadecimal digits.",
        ));
    }
    u64::from_str_radix(value, 16).map_err(|_| {
        failure(
            "INVALID_ARGUMENT",
            "prevEndHash must be 16 lowercase hexadecimal digits.",
        )
    })
}

/// Window-relative crop that a frame-relative `region` covers.
///
/// DWM omits a window's invisible resize borders from capture: the missing width splits evenly left and right and
/// the remaining height lies below the frame, so the frame starts at `(side, top)` inside the window rectangle.
pub(crate) fn frame_crop(
    window_width: i32,
    window_height: i32,
    region: &CaptureRegion,
    frame_width: u32,
    frame_height: u32,
) -> CaptureRegion {
    let side = (i64::from(window_width) - i64::from(frame_width)).max(0) / 2;
    let top = (i64::from(window_height) - i64::from(frame_height) - side).max(0);
    CaptureRegion {
        left: (side + i64::from(region.left)).max(0) as u32,
        top: (top + i64::from(region.top)).max(0) as u32,
        width: region.width,
        height: region.height,
    }
}

pub(crate) fn validate_burst_options(options: &BurstOptions) -> CaptureResult<BurstRequest> {
    let capture = validate_options(&CaptureOptions {
        window_handle: options.window_handle.clone(),
        process_id: options.process_id,
        region: None,
        max_frame_pixels: options.max_frame_pixels,
        max_image_pixels: options.max_image_pixels,
        max_dimension: options.max_dimension,
        max_image_bytes: options.max_image_bytes,
        timeout_ms: f64::from(MAX_TIMEOUT_MS),
        mask_rects: options.mask_rects.clone(),
        som_badges: options.som_badges.clone(),
        som_theme: options.som_theme.clone(),
        som_max_badges: options.som_max_badges,
    })?;
    let max_observe_ms = integer(options.max_observe_ms, 1, MAX_TIMEOUT_MS, "maxObserveMs")?;
    let quiet_ms = integer(options.quiet_ms, 1, MAX_TIMEOUT_MS, "quietMs")?;
    if quiet_ms >= max_observe_ms {
        return Err(failure(
            "INVALID_ARGUMENT",
            "quietMs must be shorter than maxObserveMs.",
        ));
    }
    let prev_end_hash = match options.prev_end_hash.as_deref() {
        None => None,
        Some(value) => Some(parse_end_hash(value)?),
    };
    let min_keyframe_gap_ms = match options.min_keyframe_gap_ms {
        None => DEFAULT_MIN_KEYFRAME_GAP_MS,
        Some(value) => u64::from(integer(value, 0, 60_000, "minKeyframeGapMs")?),
    };
    let max_keyframes = match options.max_keyframes {
        None => DEFAULT_MAX_KEYFRAMES,
        Some(value) => integer(value, 1, 32, "maxKeyframes")? as usize,
    };
    let min_dirty_ratio = match options.min_dirty_ratio {
        None => DEFAULT_MIN_DIRTY_RATIO,
        Some(value) => {
            if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                return Err(failure(
                    "INVALID_ARGUMENT",
                    "minDirtyRatio must be a finite number between 0 and 1.",
                ));
            }
            (value * 100.0) as f32
        }
    };
    let max_aligned_hamming = match options.max_aligned_hamming {
        None => DEFAULT_MAX_ALIGNED_HAMMING,
        Some(value) => integer(value, 0, 64, "maxAlignedHamming")?,
    };
    let has_previous_anchor = options
        .has_previous_anchor
        .unwrap_or(prev_end_hash.is_some());
    Ok(BurstRequest {
        handle: capture.handle,
        process_id: capture.process_id,
        max_observe_ms,
        quiet_ms,
        max_frame_pixels: capture.max_frame_pixels,
        max_image_pixels: capture.max_image_pixels,
        max_dimension: capture.max_dimension,
        max_image_bytes: capture.max_image_bytes,
        config: BurstConfig {
            min_dirty_ratio,
            min_keyframe_gap_ms,
            max_keyframes,
            max_aligned_hamming,
            prev_end_hash,
            ..BurstConfig::default()
        },
        has_previous_anchor,
        overlays: capture.overlays,
    })
}

pub(crate) fn frame_size(
    width: i32,
    height: i32,
    request: &CaptureRequest,
) -> CaptureResult<(u32, u32)> {
    if width <= 0 || height <= 0 {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected window has no capturable pixels.",
        ));
    }
    let (width, height) = (width as u32, height as u32);
    if width > request.max_dimension
        || height > request.max_dimension
        || width
            .checked_mul(height)
            .is_none_or(|pixels| pixels > request.max_frame_pixels)
    {
        return Err(failure(
            "RESULT_LIMIT",
            "The complete window exceeds the configured frame pixel or dimension limit.",
        ));
    }
    Ok((width, height))
}

pub(crate) fn resolve_region(
    width: u32,
    height: u32,
    request: &CaptureRequest,
) -> CaptureResult<CaptureRegion> {
    let region = request.region.clone().unwrap_or(CaptureRegion {
        left: 0,
        top: 0,
        width,
        height,
    });
    if region
        .left
        .checked_add(region.width)
        .is_none_or(|right| right > width)
        || region
            .top
            .checked_add(region.height)
            .is_none_or(|bottom| bottom > height)
    {
        return Err(failure(
            "INVALID_ARGUMENT",
            "The requested region must fit completely inside the captured window.",
        ));
    }
    if region.width > request.max_dimension
        || region.height > request.max_dimension
        || region
            .width
            .checked_mul(region.height)
            .is_none_or(|pixels| pixels > request.max_image_pixels)
    {
        return Err(failure(
            "RESULT_LIMIT",
            "The selected region exceeds the configured image pixel or dimension limit.",
        ));
    }
    Ok(region)
}

/** The driver may pad rows; only initialized pixel bytes enter the encoded image. */
pub(crate) fn copy_rows<'a>(
    row_pitch: usize,
    width: u32,
    height: u32,
    mut read_row: impl FnMut(usize, usize) -> CaptureResult<&'a [u8]>,
) -> CaptureResult<Vec<u8>> {
    let stride = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| failure("RESULT_LIMIT", "The pixel row is too large."))?;
    let bytes = stride
        .checked_mul(height as usize)
        .ok_or_else(|| failure("RESULT_LIMIT", "The pixel buffer is too large."))?;
    mapped_span(row_pitch, width, height)?;
    let mut pixels = allocate(bytes)?;
    for (row, target) in pixels.chunks_exact_mut(stride).enumerate() {
        let offset = row * row_pitch;
        let source = read_row(offset, stride)?;
        if source.len() != stride {
            return Err(failure(
                "OPERATION_FAILED",
                "The mapped texture does not contain the complete pixel row.",
            ));
        }
        target.copy_from_slice(source);
    }
    Ok(pixels)
}

pub(crate) fn mapped_span(row_pitch: usize, width: u32, height: u32) -> CaptureResult<usize> {
    let stride = (width as usize).checked_mul(4);
    if width == 0 || height == 0 || stride.is_none_or(|stride| row_pitch < stride) {
        return Err(failure(
            "OPERATION_FAILED",
            "The mapped texture has an invalid row pitch or dimensions.",
        ));
    }
    row_pitch
        .checked_mul(height as usize - 1)
        .and_then(|bytes| bytes.checked_add(stride.unwrap()))
        .filter(|bytes| *bytes <= isize::MAX as usize)
        .ok_or_else(|| {
            failure(
                "RESULT_LIMIT",
                "The mapped texture address range is too large.",
            )
        })
}

pub(crate) fn allocate(bytes: usize) -> CaptureResult<Vec<u8>> {
    let mut buffer = Vec::new();
    buffer.try_reserve_exact(bytes).map_err(|_| {
        failure(
            "RESULT_LIMIT",
            "The bounded capture buffer could not be allocated.",
        )
    })?;
    buffer.resize(bytes, 0);
    Ok(buffer)
}

/** Find WIC's complete PNG in a fixed-capacity memory stream without returning unused capacity. */
pub(crate) fn png_length(bytes: &[u8], width: u32, height: u32) -> CaptureResult<usize> {
    let invalid = || {
        failure(
            "OPERATION_FAILED",
            "The Windows PNG encoder returned an incomplete image.",
        )
    };
    if bytes.get(..8) != Some(b"\x89PNG\r\n\x1a\n") {
        return Err(invalid());
    }
    let mut offset: usize = 8;
    let mut image_data = false;
    loop {
        let header = bytes
            .get(offset..offset.checked_add(8).ok_or_else(invalid)?)
            .ok_or_else(invalid)?;
        let length = u32::from_be_bytes(header[..4].try_into().map_err(|_| invalid())?) as usize;
        let end = offset
            .checked_add(12)
            .and_then(|start| start.checked_add(length))
            .filter(|end| *end <= bytes.len())
            .ok_or_else(invalid)?;
        let kind = &header[4..];
        if offset == 8 {
            if kind != b"IHDR"
                || length != 13
                || bytes.get(offset + 8..offset + 12) != Some(width.to_be_bytes().as_slice())
                || bytes.get(offset + 12..offset + 16) != Some(height.to_be_bytes().as_slice())
            {
                return Err(invalid());
            }
        } else if kind == b"IHDR" {
            return Err(invalid());
        }
        if kind == b"IDAT" {
            image_data = true;
        }
        if kind == b"IEND" {
            return if length == 0 && image_data {
                Ok(end)
            } else {
                Err(invalid())
            };
        }
        offset = end;
    }
}

pub(crate) struct CaptureDeadline(Instant);

impl CaptureDeadline {
    pub fn new(now: Instant, timeout_ms: u32) -> Self {
        Self(now + Duration::from_millis(timeout_ms as u64))
    }

    pub fn remaining(&self, now: Instant) -> CaptureResult<Duration> {
        self.0
            .checked_duration_since(now)
            .filter(|duration| !duration.is_zero())
            .ok_or_else(|| {
                failure(
                    "TIMEOUT",
                    "Window capture exceeded its configured deadline.",
                )
            })
    }
}
