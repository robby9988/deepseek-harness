//! OCR runs on an isolated MTA; the helper process enforces the hard deadline.

use crate::capture::{CaptureFailure, CaptureOptions};
use crate::ocr::{self, OcrOptions, OcrValue};
use napi_derive::napi;

#[napi(object)]
pub struct OcrReply {
    pub value: Option<OcrValue>,
    pub error: Option<CaptureFailure>,
}

/// Probe installed CPU OCR and package identity without capturing pixels.
#[napi]
pub fn ocr_supported() -> bool {
    #[cfg(windows)]
    {
        std::thread::spawn(crate::ocr_windows::supported)
            .join()
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Capture an explicit window/crop and recognize it locally; never uploads image bytes.
#[napi]
pub fn ocr_window(capture: CaptureOptions, options: OcrOptions) -> OcrReply {
    let result = ocr::validate(&options)
        .and_then(|()| crate::capture::validate_options(&capture))
        .and_then(|request| {
            std::thread::Builder::new()
                .name("dsh-ocr-mta".into())
                .spawn(move || {
                    #[cfg(windows)]
                    {
                        crate::ocr_windows::recognize(request, options)
                    }
                    #[cfg(not(windows))]
                    {
                        drop((request, options));
                        Err(ocr::failure("UNAVAILABLE", "Local OCR requires Windows."))
                    }
                })
                .map_err(|_| ocr::failure("WORKER_FAILED", "Could not start the OCR thread."))?
                .join()
                .unwrap_or_else(|_| Err(ocr::failure("WORKER_FAILED", "The OCR thread failed.")))
        });
    match result {
        Ok(value) => OcrReply {
            value: Some(value),
            error: None,
        },
        Err(error) => OcrReply {
            value: None,
            error: Some(error),
        },
    }
}
