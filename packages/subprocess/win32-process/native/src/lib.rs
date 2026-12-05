//! Ordinary Windows subprocess ownership. Policy and IPC remain in the Node runner.

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi(object)]
pub struct SpawnOptions {
    pub application: Buffer,
    pub command_line: Buffer,
    pub cwd: Buffer,
    pub environment: Buffer,
    pub stdin: i32,
    pub stdout: i32,
    pub stderr: i32,
    pub control: Option<i32>,
}

/// Decode an explicitly terminated UTF-16LE value without Unicode replacement.
fn wide(bytes: &[u8], environment: bool) -> napi::Result<Vec<u16>> {
    if !bytes.len().is_multiple_of(2) {
        return Err(napi::Error::from_reason(
            "native Windows input is not UTF-16LE",
        ));
    }
    let value: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|p| u16::from_le_bytes([p[0], p[1]]))
        .collect();
    if environment {
        if value.len() < 2 || !value.ends_with(&[0, 0]) {
            return Err(napi::Error::from_reason(
                "native Windows environment is not double-NUL terminated",
            ));
        }
    } else if value.len() < 2 || value.last() != Some(&0) || value[..value.len() - 1].contains(&0) {
        return Err(napi::Error::from_reason(
            "native Windows string must be nonempty and NUL terminated",
        ));
    }
    Ok(value)
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[cfg(not(windows))]
#[napi]
pub fn probe_job_support() -> napi::Result<()> {
    Err(napi::Error::from_reason(
        "Windows Job support requires Windows",
    ))
}

#[cfg(test)]
mod tests {
    use super::wide;

    #[test]
    fn preserves_utf16_code_units_and_requires_termination() {
        assert_eq!(wide(&[0, 0xd8, 0, 0], false).unwrap(), [0xd800, 0]);
        assert!(wide(&[65, 0], false).is_err());
        assert!(wide(&[65, 0, 0], false).is_err());
        assert!(wide(&[65, 0, 0, 0, 66, 0, 0, 0], false).is_err());
    }

    #[test]
    fn environment_requires_two_terminators() {
        assert_eq!(wide(&[0, 0, 0, 0], true).unwrap(), [0, 0]);
        assert!(wide(&[0, 0], true).is_err());
    }
}
