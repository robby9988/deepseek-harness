//! Bounded notification delivery bytes independent of WinRT.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationOptions {
    pub max_queued: u32,
    pub max_text_chars: u32,
    pub max_result_bytes: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationEvent {
    pub id: u32,
    pub app_id: String,
    pub app_name: String,
    pub created_at: String,
    pub text: String,
    pub truncated: bool,
}

pub(crate) fn parse_options(text: &str) -> Result<NotificationOptions, String> {
    if text.len() > 4096 {
        return Err("Notification options exceed their byte limit.".into());
    }
    let value: NotificationOptions =
        serde_json::from_str(text).map_err(|_| "Invalid notification options JSON.")?;
    if !(1..=4096).contains(&value.max_queued)
        || !(1..=1_000_000).contains(&value.max_text_chars)
        || !(1024..=16_777_216).contains(&value.max_result_bytes)
    {
        return Err("Notification limits are outside their bounds.".into());
    }
    Ok(value)
}

pub(crate) fn truncate(text: &str, maximum: usize) -> (String, bool) {
    let mut units = 0;
    let mut output = String::new();
    for character in text.chars() {
        units += character.len_utf16();
        if units > maximum {
            return (output, true);
        }
        output.push(character);
    }
    (output, false)
}

pub(crate) fn error(code: &str, message: &str) -> String {
    serde_json::json!({ "error": { "code": format!("NOTIFICATIONS_{code}"), "message": message } })
        .to_string()
}

pub(crate) fn event_json(event: NotificationEvent, maximum: u32) -> String {
    let value = serde_json::json!({ "status": "event", "event": event }).to_string();
    if value.len() > maximum as usize {
        error(
            "RESULT_LIMIT",
            "The notification exceeds the complete response byte budget.",
        )
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn option_limits_and_unknown_keys_are_checked() {
        assert!(parse_options(r#"{"maxQueued":1,"maxTextChars":1,"maxResultBytes":1024}"#).is_ok());
        for input in [
            r#"{"maxQueued":0,"maxTextChars":1,"maxResultBytes":1024}"#,
            r#"{"maxQueued":1,"maxTextChars":1,"maxResultBytes":1024,"extra":true}"#,
        ] {
            assert!(parse_options(input).is_err());
        }
    }
    #[test]
    fn unicode_limits_never_split_surrogate_pairs() {
        assert_eq!(truncate("a😀b", 2), ("a".into(), true));
        assert_eq!(truncate("a😀b", 3), ("a😀".into(), true));
        assert_eq!(truncate("a😀b", 4), ("a😀b".into(), false));
    }
    #[test]
    fn complete_envelope_bytes_count_toward_budget() {
        let event = NotificationEvent {
            id: 1,
            app_id: "x".into(),
            app_name: "X".into(),
            created_at: "1".into(),
            text: "😀".repeat(400),
            truncated: false,
        };
        assert!(event_json(event, 1024).contains("NOTIFICATIONS_RESULT_LIMIT"));
    }
}
