//! Windows.Media.Ocr CPU recognition of owned WGC pixels. Package identity is required.

use crate::capture::{CaptureDeadline, CaptureFailure, CaptureRequest};
use crate::ocr::{OcrOptions, OcrValue, OcrWord, failure, push_word};
use crate::package_identity::has_package_identity;
use std::time::Instant;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::core::HSTRING;

struct Apartment;
impl Apartment {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

pub(crate) fn supported() -> bool {
    if !has_package_identity() {
        return false;
    }
    let Ok(_apartment) = Apartment::new() else {
        return false;
    };
    OcrEngine::AvailableRecognizerLanguages()
        .and_then(|languages| languages.Size())
        .is_ok_and(|count| count > 0)
}

fn native(error: windows::core::Error) -> CaptureFailure {
    failure(
        "OPERATION_FAILED",
        format!(
            "Windows CPU OCR failed (HRESULT 0x{:08X}).",
            error.code().0 as u32
        ),
    )
}

pub(crate) fn recognize(
    request: CaptureRequest,
    options: OcrOptions,
) -> Result<OcrValue, CaptureFailure> {
    if !has_package_identity() {
        return Err(failure(
            "UNAVAILABLE",
            "Windows CPU OCR requires a packaged desktop process.",
        ));
    }
    let _apartment = Apartment::new().map_err(native)?;
    let engine = match &options.language {
        Some(tag) => OcrEngine::TryCreateFromLanguage(
            &Language::CreateLanguage(&HSTRING::from(tag)).map_err(native)?,
        ),
        None => OcrEngine::TryCreateFromUserProfileLanguages(),
    }
    .map_err(|_| {
        failure(
            "UNAVAILABLE",
            "No installed OCR language matches the requested language.",
        )
    })?;
    let maximum = OcrEngine::MaxImageDimension().map_err(native)?;
    if request
        .region
        .as_ref()
        .is_some_and(|r| r.width > maximum || r.height > maximum)
    {
        return Err(failure(
            "RESULT_LIMIT",
            "The selected region exceeds the Windows OCR image dimension limit.",
        ));
    }
    let deadline = CaptureDeadline::new(Instant::now(), request.timeout_ms);
    let image = crate::capture_windows::capture(request, deadline)?;
    if image.region.width > maximum || image.region.height > maximum {
        return Err(failure(
            "RESULT_LIMIT",
            "Crop the window to the Windows OCR image dimension limit.",
        ));
    }
    let stream = InMemoryRandomAccessStream::new().map_err(native)?;
    let writer = DataWriter::CreateDataWriter(&stream).map_err(native)?;
    writer.WriteBytes(&image.png).map_err(native)?;
    writer
        .StoreAsync()
        .map_err(native)?
        .join()
        .map_err(native)?;
    writer.DetachStream().map_err(native)?;
    stream.Seek(0).map_err(native)?;
    let decoder = BitmapDecoder::CreateAsync(&stream)
        .map_err(native)?
        .join()
        .map_err(native)?;
    let bitmap = decoder
        .GetSoftwareBitmapConvertedAsync(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Premultiplied)
        .map_err(native)?
        .join()
        .map_err(native)?;
    let recognized = engine
        .RecognizeAsync(&bitmap)
        .map_err(native)?
        .join()
        .map_err(native)?;
    let mut value = OcrValue {
        window_handle: image.window_handle,
        process_id: image.process_id,
        source_width: image.source_width,
        source_height: image.source_height,
        region: image.region,
        language: engine
            .RecognizerLanguage()
            .map_err(native)?
            .LanguageTag()
            .map_err(native)?
            .to_string(),
        text: String::new(),
        words: Vec::new(),
        truncated: false,
    };
    let mut used_units = 0;
    'lines: for line in recognized.Lines().map_err(native)? {
        for word in line.Words().map_err(native)? {
            let rect = word.BoundingRect().map_err(native)?;
            if ![rect.X, rect.Y, rect.Width, rect.Height]
                .iter()
                .all(|v| v.is_finite() && *v >= 0.0)
                || rect.X + rect.Width > value.region.width as f32 + 1.0
                || rect.Y + rect.Height > value.region.height as f32 + 1.0
            {
                return Err(failure(
                    "PROTOCOL_ERROR",
                    "Windows OCR returned invalid word coordinates.",
                ));
            }
            if !push_word(
                &mut value,
                OcrWord {
                    text: word.Text().map_err(native)?.to_string(),
                    left: rect.X as f64,
                    top: rect.Y as f64,
                    width: rect.Width as f64,
                    height: rect.Height as f64,
                },
                &options,
                &mut used_units,
            ) {
                break 'lines;
            }
        }
    }
    Ok(value)
}
