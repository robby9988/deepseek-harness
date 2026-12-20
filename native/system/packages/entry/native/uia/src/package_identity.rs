//! Detect package identity without activating a WinRT factory.

use windows::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;

pub(crate) fn has_package_identity() -> bool {
    let mut length = 0;
    (unsafe { GetCurrentPackageFullName(&mut length, None) }) == ERROR_INSUFFICIENT_BUFFER
}
