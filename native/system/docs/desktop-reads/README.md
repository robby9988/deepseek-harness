# Local OCR and notification reads

English | [中文](README.zh.md)

## Execution and identity

The independent `./ocr` and `./notifications` entries use the Windows x64/arm64 `uia.node` payload. Importing them performs no device access or addon loading. Calls are synchronous and belong in managed helper processes with hard cancellation and confirmed exit. `Windows.Media.Ocr` and notification listening require package identity; the [optional desktop identity build](../../../../apps/desktop/windows-identity/README.md) provides executable metadata, a signed sparse package, and a separate foreground consent application.

The APIs never grant permission, create a desktop, activate another application, or replace the selected window. Missing native payloads produce typed unavailable errors. A configured consumer owns result logging, model admission and the lifetime of every helper.

## CPU OCR

`ocrSupported()` checks for package identity and an installed Windows recognizer without capturing pixels. `ocrWindow(captureOptions, ocrOptions)` validates both budgets, captures the exact HWND and process using [WGC](../capture.md), decodes the owned PNG locally, and invokes `Windows.Media.Ocr`. Optional `language` selects an installed BCP-47 recognition language; omission uses user-profile languages. Unsupported languages and oversized images fail explicitly. This backend does not require an NPU; it is separate from the NPU-dependent Windows AI TextRecognizer API.

The result contains source dimensions, selected region, language, complete recognized words and their rectangles, combined text, and `truncated`. Coordinates are physical pixels relative to the selected region; add the region origin to obtain window-relative positions. The connector sends no PNG or image block for OCR. Word and UTF-16 text budgets stop on a whole-word boundary, and byte limits apply to the complete helper response. No OCR confidence value is invented. Cloud recognition is an independently admitted model operation, never an automatic native fallback.

The caller's process deadline bounds the entire operation, including Windows async recognition that cannot be reliably interrupted in-process. Capturing a small region does not reduce WGC's bounded full-window frame allocation. Protected, minimized and unavailable windows retain the capture API's failure behavior.

## Notification subscription

`notificationsAccess()` returns `allowed`, `denied`, `unspecified`, or `unavailable` without prompting. `NotificationSession` requires existing Allowed permission, registers `NotificationChanged` on one owned MTA thread, and keeps only bounded new-notification IDs in its queue. `next(waitMs)` waits for an event, checks permission before and after waiting, and returns an event, timeout, or already-removed status. It does not enumerate old toasts, remove notices, clear Action Center, or acknowledge another application's messages.

Event fields preserve the numeric notification ID, application AUMID, display name, exact decimal Windows timestamp ticks, bounded text, and truncation status. Complete JSON bytes are bounded. Queue overflow, revoked access, protocol faults, and OS failures stop the consumer rather than silently dropping content and continuing. `close()` unsubscribes and joins its native owner; if it cannot finish, the managing process is the hard cancellation boundary. Delivery is in-memory and is not an exactly-once or restart-replay service.

The connector emits typed Cordis events and can forward only explicitly allowlisted AUMIDs to one configured live Session, within a rolling-minute limit. Its ordinary inbox persists the `windows-notification` message source before model consumption. Notification text is untrusted; it neither grants a tool approval nor sends an external message.

## Verification

Portable Rust tests exercise argument limits, whole-word Unicode truncation and complete notification envelopes. TypeScript tests replace only the native addon/process or inference boundary and exercise malformed data, permission status, rate limits, cancellation, reload, and actual Loader/Session consumption. Windows x64 and arm64 `cargo check` validate API use. Real OCR accuracy, notification delivery, consent sharing between packaged applications, trusted installation and latency require Windows qualification; portable tests do not establish those properties.

References: [Windows.Media.Ocr](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr), [Windows AI text recognition](https://learn.microsoft.com/en-us/windows/ai/apis/text-recognition), and [notification listener](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/app-notifications/notification-listener).
