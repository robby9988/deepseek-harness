//! N-API exports for the capture-excluded click-through HUD overlay.

use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::overlay::{self, OverlayTargetOptions};

fn napi_error(error: crate::overlay::OverlayFailure) -> Error {
    Error::new(Status::GenericFailure, format!("{}: {}", error.code, error.message))
}

/// Probes whether this host supports `WDA_EXCLUDEFROMCAPTURE` layered overlay windows.
#[napi]
pub fn overlay_supported() -> bool {
    #[cfg(windows)]
    {
        crate::overlay_windows::overlay_supported()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Owns one capture-excluded click-through HUD window on a dedicated Win32 UI thread.
#[napi]
pub struct OverlaySession {
    #[cfg(windows)]
    inner: Option<crate::overlay_windows::WindowsOverlay>,
}

#[napi]
impl OverlaySession {
    #[napi(constructor)]
    pub fn new(label: String) -> Result<Self> {
        let label = overlay::validate_label(&label, "label").map_err(napi_error)?;
        #[cfg(windows)]
        {
            let inner = crate::overlay_windows::WindowsOverlay::new(label).map_err(napi_error)?;
            Ok(Self { inner: Some(inner) })
        }
        #[cfg(not(windows))]
        {
            drop(label);
            Err(napi_error(overlay::failure(
                "UNAVAILABLE",
                "Capture-excluded HUD overlays require Windows x64 or arm64.",
            )))
        }
    }

    #[napi]
    pub fn show_target(&self, options: OverlayTargetOptions) -> Result<()> {
        let request = overlay::validate_target(&options).map_err(napi_error)?;
        #[cfg(windows)]
        {
            let Some(inner) = &self.inner else {
                return Err(napi_error(overlay::failure(
                    "DISPOSED",
                    "Overlay session is closed.",
                )));
            };
            inner.show_target(request).map_err(napi_error)
        }
        #[cfg(not(windows))]
        {
            drop(request);
            Err(napi_error(overlay::failure(
                "UNAVAILABLE",
                "Capture-excluded HUD overlays require Windows x64 or arm64.",
            )))
        }
    }

    #[napi]
    pub fn hide(&self) -> Result<()> {
        #[cfg(windows)]
        {
            let Some(inner) = &self.inner else {
                return Err(napi_error(overlay::failure(
                    "DISPOSED",
                    "Overlay session is closed.",
                )));
            };
            inner.hide().map_err(napi_error)
        }
        #[cfg(not(windows))]
        {
            Err(napi_error(overlay::failure(
                "UNAVAILABLE",
                "Capture-excluded HUD overlays require Windows x64 or arm64.",
            )))
        }
    }

    #[napi]
    pub fn close(&mut self) {
        #[cfg(windows)]
        {
            if let Some(mut inner) = self.inner.take() {
                inner.close();
            }
        }
    }
}
