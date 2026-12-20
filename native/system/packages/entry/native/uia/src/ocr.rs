//! Bounded OCR requests and owned text; the CPU engine does not require an NPU.

use crate::capture::{CaptureFailure, CaptureRegion};
#[cfg(not(test))]
use napi_derive::napi;

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct OcrOptions {
    pub language: Option<String>,
    pub max_words: f64,
    pub max_text_chars: f64,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct OcrWord {
    pub text: String,
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[cfg_attr(not(test), napi(object))]
#[derive(Clone, Debug)]
pub struct OcrValue {
    pub window_handle: String,
    pub process_id: u32,
    pub source_width: u32,
    pub source_height: u32,
    pub region: CaptureRegion,
    pub language: String,
    pub text: String,
    pub words: Vec<OcrWord>,
    pub truncated: bool,
}

pub(crate) fn failure(code: &str, message: impl Into<String>) -> CaptureFailure {
    CaptureFailure {
        code: format!("OCR_{code}"),
        message: message.into(),
    }
}

pub(crate) fn validate(options: &OcrOptions) -> Result<(), CaptureFailure> {
    for (name, value, max) in [
        ("maxWords", options.max_words, 10_000.0),
        ("maxTextChars", options.max_text_chars, 1_000_000.0),
    ] {
        if !value.is_finite() || value.fract() != 0.0 || value < 1.0 || value > max {
            return Err(failure(
                "INVALID_ARGUMENT",
                format!("{name} is outside its integer budget."),
            ));
        }
    }
    if let Some(language) = &options.language {
        if language.is_empty()
            || language.len() > 85
            || !language
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err(failure(
                "INVALID_ARGUMENT",
                "language must be a bounded BCP-47 language tag.",
            ));
        }
    }
    Ok(())
}

pub(crate) fn push_word(
    value: &mut OcrValue,
    word: OcrWord,
    options: &OcrOptions,
    used_units: &mut usize,
) -> bool {
    let separator = usize::from(!value.text.is_empty());
    let addition = separator + word.text.encode_utf16().count();
    if value.words.len() >= options.max_words as usize
        || *used_units + addition > options.max_text_chars as usize
    {
        value.truncated = true;
        return false;
    }
    if separator != 0 {
        value.text.push(' ');
    }
    value.text.push_str(&word.text);
    *used_units += addition;
    value.words.push(word);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options() -> OcrOptions {
        OcrOptions {
            language: None,
            max_words: 2.0,
            max_text_chars: 4.0,
        }
    }
    fn value() -> OcrValue {
        OcrValue {
            window_handle: "1".into(),
            process_id: 1,
            source_width: 10,
            source_height: 10,
            region: CaptureRegion {
                left: 0,
                top: 0,
                width: 10,
                height: 10,
            },
            language: "en-US".into(),
            text: String::new(),
            words: Vec::new(),
            truncated: false,
        }
    }
    fn word(text: &str) -> OcrWord {
        OcrWord {
            text: text.into(),
            left: 0.0,
            top: 0.0,
            width: 1.0,
            height: 1.0,
        }
    }

    #[test]
    fn rejects_nonfinite_fractional_and_out_of_range_budgets() {
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY, 1.5, 10_001.0] {
            assert!(
                validate(&OcrOptions {
                    max_words: bad,
                    ..options()
                })
                .is_err()
            );
        }
        assert!(validate(&options()).is_ok());
        assert!(
            validate(&OcrOptions {
                language: Some("en-US".into()),
                ..options()
            })
            .is_ok()
        );
        assert!(
            validate(&OcrOptions {
                language: Some("en\0US".into()),
                ..options()
            })
            .is_err()
        );
    }

    #[test]
    fn keeps_complete_unicode_words_and_marks_truncation() {
        let mut value = value();
        let mut used_units = 0;
        assert!(push_word(
            &mut value,
            word("😀"),
            &options(),
            &mut used_units
        ));
        assert!(push_word(
            &mut value,
            word("a"),
            &options(),
            &mut used_units
        ));
        assert!(!push_word(
            &mut value,
            word("b"),
            &options(),
            &mut used_units
        ));
        assert_eq!(value.text, "😀 a");
        assert!(value.truncated);
        assert_eq!(value.words.len(), 2);
        assert_eq!(used_units, 4);
    }
}
