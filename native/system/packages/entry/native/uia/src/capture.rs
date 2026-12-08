//! Capture input validation and bounded pixel/PNG operations, independent of Windows.

#[cfg(not(test))]
use napi_derive::napi;
use std::time::{Duration, Instant};

pub(crate) const MAX_DIMENSION: u32 = 16_384;
pub(crate) const MAX_PIXELS: u32 = 67_108_864;
pub(crate) const MAX_IMAGE_BYTES: u32 = 16_777_216;
pub(crate) const MAX_TIMEOUT_MS: u32 = 300_000;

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
