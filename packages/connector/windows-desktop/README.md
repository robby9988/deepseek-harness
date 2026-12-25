---
description: "Configure running Office documents, clipboard writes, bounded CIM system queries, and permission-aware toast notifications on Windows. GUI control lives in device-control packages."
kind: "package-reference"
---

# @deepseek-ai/dsh-windows-desktop

English | [中文](README.zh.md)

## Summary

Read open Excel workbooks, including unsaved edits, and extract headings from open Word documents. Query Windows processes, the foreground window, hardware, and network configuration. Optional Office and clipboard writes require per-call host approval; optional toast notifications listen only with existing Windows package identity and user consent. Desktop GUI automation (UIA, window capture, OCR, controlled input, and `desktop:`) moved to [`@deepseek-ai/dsh-device-control`](../../device-control/device-control/README.md), [`@deepseek-ai/dsh-device-win32`](../../device-control/device-win32/README.md), and [`@deepseek-ai/dsh-tool-device-control`](../../device-control/tool-device-control/README.md).

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this optional plugin alongside the existing tools and local Windows subprocess provider. The plugin registers no tools in a POSIX execution environment. It probes Office registration when loaded and omits tools for applications that are not installed; reload after installing Office. File-based Office processing remains available through [Office kit](../../document/office-kit/README.md).

```yaml
- id: windows-desktop
  name: '@deepseek-ai/dsh-windows-desktop'
  config:
    enableMutations: false
```

The Office, clipboard, and system-query worker uses built-in `powershell.exe` by default; `executable` can select Windows PowerShell 5.1 or PowerShell 7 on Windows. Desktop operations require the user's interactive session and access to the target applications. Workers run with the subprocess provider's desktop privileges, outside the restricted-token PowerShell sandbox. Enabling this plugin grants desktop read access beyond the workspace filesystem.

### Settings and approvals

The [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-windows-desktop) lists every accepted setting. These limits apply to acquisition and complete JSON messages, independently of later model-output retention.

| Setting | Default | Effect |
|---|---|---|
| `enableMutations` | `false` | Exposes writes; every write still requests host approval. |
| `timeoutMs` | `15000` | Bounds one dispatched request, including worker startup. |
| `shutdownTimeoutMs` | `5000` | Bounds confirmation that the managed worker range has exited. |
| `maxItems` | `200` | Caps listed items and the number of Word paragraphs scanned. |
| `maxCells` | `10000` | Caps the cells in an Excel range. |
| `maxTextChars` | `32768` | Caps input fields and individual cell text. |
| `maxResultBytes` / `maxRequestBytes` | `262144` | Caps complete UTF-8 response/request frames. |

Approval happens inside each mutation executor. A missing approval service or channel, rejection, or cancellation prevents dispatch. Unloading the plugin cancels pending approval requests and prevents their writes from dispatching, even if an approval answer arrives later. Unloading or replacing the approval service also cancels writes that used that service, including approved requests still queued behind reads; desktop read tools remain available. Excel edits, Outlook drafts, and clipboard writes require separate approval; none accepts an `approved` argument supplied by the model.

### New notification events

Set `notifications.enabled: true` to listen only when Windows already grants the packaged application notification access. Denied, unspecified, or unavailable access disables subscription without prompting. The separate foreground permission application owns consent. The native listener receives newly added notifications, bounds queued IDs and text, and checks OS access before and after each wait. Permission revocation, queue overflow, malformed output, or a worker failure stops the listener and emits its stopped event; plugin unload cancels the pending read and confirms worker exit. Restart/reload is required to resume. It does not replay notifications missed while stopped.

The producer emits typed `windows-desktop/notification` events. To wake an existing Session, additionally set `notifications.forwardToSession` to its exact live id and provide explicit `notifications.appIds` AUMIDs. Empty forwarding configuration only emits events. `notifications.maxForwardsPerMinute` defaults to 10; over-budget notices and unavailable destination Sessions are reported without enqueueing. Native `maxQueued` defaults to 256 and `waitMs` to 5000, below the shared request deadline.

Allowed notices enter the ordinary Agent inbox with the `windows-notification` source, exact OS id, app id and timestamp, and bounded untrusted notification text. The source survives Session persistence before reaching model input. It can wake a configured workflow/goal Session to prepare drafts; it cannot grant approval, send mail or IM, or clear Action Center. The user can revoke access in Windows Settings.

### Attached documents and clipboard content

List Excel or Word documents before reading or writing them. Each returned id belongs to that Agent and worker. Listing the same application again replaces its ids; a worker restart or closed document requires a fresh list. The connector uses the instance registered in ROT, which may differ from the foreground instance. A registration probe succeeding does not imply that the application is running; an unavailable instance produces an actionable failure.

Excel reads return raw `Value2` values, including serial numbers for dates. Writes require an exact rectangular matrix and accept literal JSON scalar values; formula-like strings, read-only workbooks, and ranges containing merged cells are rejected before assignment. A write does not call `Save`, and `saved:false` describes that action, not a guarantee against Office AutoSave or the user's own save. Excel events and recalculation may run. Word outlines scan at most `maxItems` paragraphs and disclose incomplete results through `truncated`; text truncation avoids splitting UTF-16 surrogate pairs.

Outlook explicitly selects plain-text format before saving a draft without sending it; the default Drafts folder may synchronize with the user's mail service. HTML clipboard writes require a plain-text fallback and use UTF-8 byte offsets. File clipboard writes carry existing local absolute file paths, not file handles or contents. Before preparing the file list, the connector checks the drive and each path segment; mapped network drives and reparse points, including symbolic links and junctions, are rejected. The clipboard adapter does not paste, press keys, or deliver messages; clipboard content remains available after the worker exits.

### Failure and recovery

A dispatched request's timeout, cancellation, malformed response, or transport failure stops the affected worker and waits for its managed process range to exit. Invalid UTF-8 is a protocol failure rather than replacement text in a successful result. Cancelling a queued request prevents dispatch without interrupting an active read. The next request after worker termination starts a fresh worker. A possibly dispatched write reports `WINDOWS_DESKTOP_OUTCOME_UNKNOWN`; inspect the target before retrying. No write is automatically retried or rolled back. Failure to confirm worker exit disables further requests for that worker and reports `WINDOWS_DESKTOP_CLEANUP_FAILED`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host validates tool arguments, acquires approval, and sends JSON lines to Agent-owned PowerShell STA workers for Office, clipboard, and CIM requests. Notifications use a separate host-local Node worker importing `@deepseek-ai/node-addon-system/notifications`. A short encoded bootstrap reads the fixed PowerShell script over stdin, avoiding Windows command-line length limits.

JSON decoding preserves strings, including timestamp-looking text. It uses `ConvertFrom-Json -DateKind String` when available and otherwise the framework JSON reader in the interop type. Plugin and Agent disposal join worker termination before releasing owned resources.

| Source | Responsibility |
|---|---|
| [tools.ts](src/tools.ts) | Tool schemas, argument limits, and mandatory mutation approval. |
| [worker-client.ts](src/worker-client.ts) | Serial requests, byte limits, deadlines, and process recovery. |
| [script.ts](src/script.ts) | Allowlisted Office, clipboard, and CIM operations. |
| [native-read-script.ts](src/native-read-script.ts) | Isolated Node helper for notification reads. |
| [notifications.ts](src/notifications.ts) | OS notification listener and allowlisted Session forwarding. |
| [clipboard.ts](src/clipboard.ts) | CF_HTML byte framing. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device control gateway](../../device-control/device-control/README.md) — privacy-screened, risk-gated GUI automation replacing legacy UIA/capture/OCR tools.
- [Tools](../../core/tools/README.md) — execution, canonical results, and presentation.
- [User approval](../../interaction/user-approval/README.md) — recorded approval decisions.
- [Subprocess](../../subprocess/subprocess/README.md) — managed process lifetime.
- [Windows desktop migration guide](../../../docs/upgrade-guide/v0.2.3-alpha.3/windows-desktop-device-control-migration/guide.md) — upgrading from removed GUI automation keys and tools.

<a id="model-experience"></a>
## Model Experience

### Installed desktop tools

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-windows-desktop) describes the available operations (`windows_desktop_query`, `windows_office_list`, `windows_excel_read`, `windows_excel_write`, `windows_word_outline`, `windows_outlook_draft`, and `windows_clipboard_write`). Office schemas appear only for registered applications, and mutation schemas require `enableMutations`. The plugin adds no system-prompt section.

#### Token effect

The registered schemas contribute context only while this plugin is mounted in the Agent's scope. Structured desktop operations return bounded JSON.

#### KV Cache effect

Schemas remain stable for a loaded plugin. Reloading with different Office capabilities or mutation settings changes the tool-schema prefix and can invalidate reuse from that point.

### Desktop operation results

#### What the model sees

Successful results render the canonical JSON object. Failures retain typed error codes through the tool registry, including unavailable applications, stale document ids, denied approval, output limits, and unknown write outcomes. Result data enters the existing tool/result Session record.

#### Token effect

Each completed call appends a result bounded by the configured acquisition limits and the existing tool-output retention policy. Approval requests and decisions use the existing approval service's recording behavior.

#### KV Cache effect

Tool results append to history without rewriting earlier messages. The model provider owns cache availability and eviction.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Interactive Windows session** — the worker requires ordinary desktop access; service sessions, different users or integrity levels, and locked-down COM policies can prevent attachment.
- **Office instance selection** — ROT attachment reaches one registered instance, not every Excel or Word instance. New Outlook and Office web applications are outside the classic COM path.
- **Mutation recovery** — the connector has no filesystem snapshot or application transaction. Killing the worker cannot undo a completed COM call, Excel event, Outlook draft, or clipboard replacement.
- **GUI automation** — UIA, window capture, OCR, controlled input, overlays, and the read-only `desktop:` drive moved to `@deepseek-ai/dsh-device-control`, `@deepseek-ai/dsh-device-win32`, and `@deepseek-ai/dsh-tool-device-control`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
