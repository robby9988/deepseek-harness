---
description: "Configure Windows control inspection, window capture, running Office documents, clipboard data, and bounded system queries. Understand approvals, image limits, and worker recovery."
kind: "package-reference"
---

# @deepseek-ai/dsh-windows-desktop

English | [中文](README.zh.md)

## Summary

Read open Excel workbooks, including unsaved edits, and extract headings from open Word documents. Query Windows processes, the foreground window, hardware, and network configuration. Optional UI Automation reads bounded control trees and performs approved Invoke or SetValue actions; optional window capture returns images without bringing the target forward. Optional Office and clipboard writes also require separate approval. Desktop access extends beyond workspace files; interruption discards retained references, and an uncertain write requires inspection before retrying.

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
| `maxResultBytes` / `maxRequestBytes` | `262144` | Caps complete UTF-8 response/request frames; capture responses have a separate PNG-derived allowance. |

Approval happens inside each mutation executor. A missing approval service or channel, rejection, or cancellation prevents dispatch. Unloading the plugin cancels pending approval requests and prevents their writes from dispatching, even if an approval answer arrives later. Unloading or replacing the approval service also cancels writes that used that service, including approved requests still queued behind reads; desktop read tools remain available. A late answer from the previous service cannot authorize a new operation. The existing approval service records the request and decision in the Session. UIA actions, Excel edits, Outlook drafts, and clipboard writes require separate approval; none accepts an `approved` argument supplied by the model.

### UI Automation control trees

Set `uia.enabled: true` to expose `windows_uia_snapshot`. The default `uia.backend: auto` probes the native addon when the subprocess provider supports host-local Node workers. If the addon is unavailable, the plugin confirms that its probe has exited before selecting a separate PowerShell UIA worker. Without host-local Node support, `auto` selects PowerShell directly. UIA remains disabled by default. Add `enableMutations: true` to expose `windows_uia_invoke` and `windows_uia_set_value`; each still requires host approval.

Choose `uia.backend: native` to require the prebuilt Windows x64 or arm64 addon and host-local Node workers. Choose `powershell` to use managed .NET UI Automation without the addon. The configured `executable` must provide `UIAutomationClient`, `UIAutomationTypes`, and `WindowsBase`; built-in Windows PowerShell 5.1 is the default. A PowerShell 7 installation that lacks these assemblies fails capability probing explicitly.

Backend selection happens only during plugin startup. Protocol errors, timeouts, cancellation, and unconfirmed probe cleanup prevent startup rather than selecting another backend. Once selected, the backend stays fixed until plugin reload, including after a worker restarts. A dispatched action is never replayed through another backend.

| UIA setting | Default | Effect |
|---|---|---|
| `uia.enabled` | `false` | Enables control inspection and capability probing. |
| `uia.backend` | `auto` | Selects `auto`, `native`, or `powershell` during startup. |
| `uia.maxNodes` | `256` | Caps returned controls. |
| `uia.maxScanNodes` | `2048` | Caps visited controls; must be at least `uia.maxNodes`. |
| `uia.maxDepth` | `12` | Caps child depth below the selected window. |
| `uia.connectionTimeoutMs` | `500` | Limits native provider connection waits where Windows honors them. |
| `uia.transactionTimeoutMs` | `2000` | Limits native provider transaction waits where Windows honors them. |
| `uia.snapshotTtlMs` | `30000` | Limits the age of the single retained snapshot. |

Call `windows_uia_snapshot` with an optional decimal or hexadecimal `windowHandle`; omitting it selects the foreground window. Results contain numeric control types, names, automation ids, bounds, state flags, and supported `invoke`/`value` patterns. Check `truncated` and `reasons` before treating a tree as complete. Text and complete response bytes also use the shared limits. UIA reads neither password values nor screenshots.

Pass the returned `snapshotId` and `elementId` unchanged to an action. They belong to the calling Agent's UIA worker. A fresh snapshot, expiry, or worker restart invalidates them; waiting for approval does not extend their lifetime. Each attempted UIA action consumes its snapshot, including an action that fails. Read a new snapshot before the next action. SetValue accepts empty text to clear a writable control. Disabled controls, unsupported patterns, and read-only values fail explicitly, with no mouse or keyboard fallback. UIA does not lock the application against concurrent user edits; an Invoke action can submit, delete, open dialogs, or otherwise change application state.

### Window images

Set `capture.enabled: true` to expose `windows_capture_window`. This requires Windows 10 version 1903 or later, a matching native payload, host-local Node workers, an attachment store, and the model service. Each call checks that the current model accepts images before reading the window. Capture is independent of `uia.enabled` and does not require mutation approval.

Pass an explicit `windowHandle` string and its `processId` from a desktop query or UIA snapshot. The optional `region` contains `left`, `top`, `width`, and `height` in physical pixels relative to the captured window, not screen coordinates. Omitting the region captures the whole window. The connector never substitutes the foreground window, another window, or the entire display when the target fails. It does not restore minimized windows or bring them forward, and the Windows capture border remains enabled.

`capture.maxFramePixels` and `capture.maxDimension` bound the whole source before allocating the frame pool, including for a small crop. `capture.maxImagePixels` and `capture.maxImageBytes` bound the returned region and encoded PNG; lower attachment limits take precedence. `capture.timeoutMs` bounds the first-frame wait, while the shared `timeoutMs` still bounds the complete worker request. The capture worker accounts for base64 expansion and complete response metadata without raising Office or UIA response limits.

The result records the source dimensions and region alongside the stored image reference. Attachment normalization may resize or re-encode the image; its `width`, `height`, and `originalDimensions` describe the stored image. To map a point from the displayed image back to the captured window, scale each axis by the region dimension divided by the stored image dimension, then add the region's `left` or `top`. The result is durably stored before its image block enters the Session; PNG base64 is never model-visible text.

Cancellation or unloading the attachment/model service prevents a late image result. If cancellation arrives during attachment storage, the tool waits for that storage operation to finish before rejecting; an already stored content-addressed image may remain.

### Local OCR and an empty control tree

Set `ocr.enabled: true` to expose `windows_ocr_window`. The Windows.Media.Ocr backend uses CPU-compatible local recognition and requires package identity, an installed recognition language, the WGC addon, and host-local Node workers. It does not require an image-capable cloud model. `ocr.language` selects an installed BCP-47 language; empty selects user-profile languages. `ocr.maxWords` defaults to 2048. Recognition uses the capture dimension/pixel budgets and the shared text, response-byte and process deadlines; no PNG leaves the helper.

`ocr.fallbackForEmptyTree: true` additionally requires `uia.enabled`. After a successful UIA snapshot with no named non-root controls, the snapshot tool reads OCR from exactly that snapshot's HWND and process, returning it in an `ocr` field of the same logged result. The combined result remains within `maxResultBytes`. It does not retry failed UIA reads/actions, guess a different target, or silently invoke a cloud model. For other incomplete trees, use the explicit OCR tool with a bounded region. Word rectangles are relative to the selected region; add its origin for window-relative coordinates.

The [native reads reference](../../../native/system/docs/desktop-reads/README.md) owns recognition requirements. Standard NSIS builds have no package identity; the optional [identity packaging route](../../../apps/desktop/windows-identity/README.md) supplies matching executable manifests and a signed sparse package. Windows AI TextRecognizer is a different NPU-dependent API; this plugin does not claim a CPU fallback inside that API.

### Read-only desktop directory

Set `desktopDrive: true` alongside `uia.enabled` and the persistent PowerShell tool to mirror the last accepted UIA result at `desktop:\windows\<decimal HWND>\tree.json`. This is an Agent-owned read-only cache of already logged data. Windows PowerShell 5.1 supports listing `desktop:\` and reading the snapshot path. Directory navigation performs no extra device reads and holds no credentials. Refresh with `windows_uia_snapshot`; a subsequent snapshot or action attempt, failure, expiry, or owner disposal invalidates the cache. Invoke and SetValue require their existing approved tools.

### New notification events

Set `notifications.enabled: true` to listen only when Windows already grants the packaged application notification access. Denied, unspecified, or unavailable access disables subscription without prompting. The separate foreground permission application owns consent. The native listener receives newly added notifications, bounds queued IDs and text, and checks OS access before and after each wait. Permission revocation, queue overflow, malformed output, or a worker failure stops the listener and emits its stopped event; plugin unload cancels the pending read and confirms worker exit. Restart/reload is required to resume. It does not replay notifications missed while stopped.

The producer emits typed `windows-desktop/notification` events. To wake an existing Session, additionally set `notifications.forwardToSession` to its exact live id and provide explicit `notifications.appIds` AUMIDs. Empty forwarding configuration only emits events. `notifications.maxForwardsPerMinute` defaults to 10; over-budget notices and unavailable destination Sessions are reported without enqueueing. Native `maxQueued` defaults to 256 and `waitMs` to 5000, below the shared request deadline.

Allowed notices enter the ordinary Agent inbox with the `windows-notification` source, exact OS id, app id and timestamp, and bounded untrusted notification text. The source survives Session persistence before reaching model input. It can wake a configured workflow/goal Session to prepare drafts; it cannot grant approval, send mail or IM, or clear Action Center. The user can revoke access in Windows Settings.

### Attached documents and clipboard content

List Excel or Word documents before reading or writing them. Each returned id belongs to that Agent and worker. Listing the same application again replaces its ids; a worker restart or closed document requires a fresh list. The connector uses the instance registered in ROT, which may differ from the foreground instance. A registration probe succeeding does not imply that the application is running; an unavailable instance produces an actionable failure.

Excel reads return raw `Value2` values, including serial numbers for dates. Writes require an exact rectangular matrix and accept literal JSON scalar values; formula-like strings, read-only workbooks, and ranges containing merged cells are rejected before assignment. A write does not call `Save`, and `saved:false` describes that action, not a guarantee against Office AutoSave or the user's own save. Excel events and recalculation may run. Word outlines scan at most `maxItems` paragraphs and disclose incomplete results through `truncated`; text truncation avoids splitting UTF-16 surrogate pairs.

Outlook explicitly selects plain-text format before saving a draft without sending it; the default Drafts folder may synchronize with the user's mail service. HTML clipboard writes require a plain-text fallback and use UTF-8 byte offsets. File clipboard writes carry existing local absolute file paths, not file handles or contents. Before preparing the file list, the connector checks the drive and each path segment; mapped network drives and reparse points, including symbolic links and junctions, are rejected. These checks describe the paths at preparation time; receiving applications resolve them again when they later consume the clipboard. The clipboard adapter does not paste, press keys, or deliver messages; clipboard content remains available after the worker exits.

### Failure and recovery

A dispatched request's timeout, cancellation, malformed response, or transport failure stops the affected worker and waits for its managed process range to exit. Invalid UTF-8 is a protocol failure rather than replacement text in a successful result. Cancelling a queued request prevents dispatch without interrupting an active read. The next request after worker termination starts a fresh worker. A possibly dispatched write reports `WINDOWS_DESKTOP_OUTCOME_UNKNOWN`; inspect the target before retrying. No write is automatically retried or rolled back. Failure to confirm worker exit disables further requests for that worker and reports `WINDOWS_DESKTOP_CLEANUP_FAILED`.

The Office adapter neither closes attached applications nor changes global `DisplayAlerts` settings. Native UIA provider waits supplement the managed worker deadline; they do not guarantee a complete operation's latency. Managed PowerShell UIA has no equivalent per-provider connection or transaction timeout settings and does not configure the native automatic-focus switch. Its blocking calls remain bounded by the outer `timeoutMs` deadline and worker termination; target applications may change focus. The [local subprocess provider](../../subprocess/subprocess-local/README.md) owns Job Object support, environment scrubbing, termination, and any documented containment fallback; this plugin does not upgrade those guarantees.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host validates tool arguments, acquires approval, and sends JSON lines to Agent-owned workers. Office, clipboard, and CIM requests use a PowerShell STA worker. A short encoded bootstrap reads the fixed script over stdin, avoiding Windows command-line length limits. COM and foreground-window access use a small in-process .NET interop definition; this path requires no additional C++/Rust build tools, kernel driver, or native package.

UIA requests use either a managed Node helper with the lazy [native UIA entry](../../../native/system/docs/uia.md), or a separate PowerShell process started with `-MTA`. The native session owns its MTA thread; the PowerShell session uses managed UI Automation and retains live control references in its own process. Node execution is explicit under Electron, and synchronous UIA calls stay outside the desktop Host process. Both UIA backends use the same serial request, byte-limit, approval, and cancellation rules; neither shares retained identities with the Office worker.

Capture uses a third Agent-owned Node worker and the independent [native capture entry](../../../native/system/docs/capture.md). Each native request owns its WGC frame pool, D3D resources, and MTA thread; no UIA references cross into capture. The attachment service owns durable image validation, normalization, and storage.

JSON decoding preserves strings, including timestamp-looking text. It uses `ConvertFrom-Json -DateKind String` when available and otherwise the framework JSON reader in the interop type. The compatibility path initializes that type at worker startup; newer PowerShell versions defer initialization until a desktop operation needs it.

The worker preserves exact document COM references between calls and releases transient references after each operation. The existing persistent PowerShell tool remains independent: its interactive PTY and user-entered commands do not carry the desktop protocol or document state. Plugin and Agent disposal join worker termination before releasing owned resources.

| Source | Responsibility |
|---|---|
| [tools.ts](src/tools.ts) | Tool schemas, argument limits, and mandatory mutation approval. |
| [worker-client.ts](src/worker-client.ts) | Serial requests, byte limits, deadlines, and process recovery. |
| [script.ts](src/script.ts) | Allowlisted Office, clipboard, and CIM operations. |
| [uia-script.ts](src/uia-script.ts) | Node helper, native UIA dispatch, and error translation. |
| [uia-powershell-script.ts](src/uia-powershell-script.ts) | Managed UIA acquisition, retained controls, and bounded JSON protocol. |
| [capture-tools.ts](src/capture-tools.ts) | Image-route admission, window arguments, durable image results, and presentation. |
| [capture-script.ts](src/capture-script.ts) | Native capture dispatch, reduced image limits, and bounded base64 transport. |
| [clipboard.ts](src/clipboard.ts) | CF_HTML byte framing. |

Package tests cover the real Loader and Session tool pipeline with external process/model fixtures, including separately approved UIA actions and refreshed control identities. The read-only Office/system smoke runs in the blocking native test job in [Windows CI](../../../.github/workflows/ci-windows.yml) and self-skips elsewhere. The same job selects PowerShell protocol tests that execute the actual script with mock Office/CIM objects, requiring Windows PowerShell 5.1 and also exercising PowerShell 7 when available. [Native UIA verification](../../../native/system/docs/uia.md#verification) owns real Windows control execution. Real Office attachment, clipboard persistence, permission differences, and user dialogs still require Windows acceptance checks; these tests do not establish the roadmap's latency targets.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Tools](../../core/tools/README.md) — execution, canonical results, and presentation.
- [User approval](../../interaction/user-approval/README.md) — recorded approval decisions.
- [Subprocess](../../subprocess/subprocess/README.md) — managed process lifetime.
- [Native UIA](../../../native/system/docs/uia.md) — control ownership, platform support, and Windows verification.
- [Native window capture](../../../native/system/docs/capture.md) — image acquisition, pixel limits, and Windows verification.
- [Microsoft Office automation](https://learn.microsoft.com/en-us/previous-versions/office/troubleshoot/office-developer/use-visual-c-automate-run-program-instance) — running-instance selection and ROT registration.
- [HTML clipboard format](https://learn.microsoft.com/en-us/windows/win32/dataxchg/html-clipboard-format) — UTF-8 offsets and fragment framing.

<a id="model-experience"></a>
## Model Experience

### Installed desktop tools

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-windows-desktop) describes the available operations. Office schemas appear only for registered applications; UIA schemas require `uia.enabled`, capture requires `capture.enabled`, OCR requires `ocr.enabled`, and mutation schemas additionally require `enableMutations`. The plugin adds no system-prompt section.

#### Token effect

The registered schemas contribute context only while this plugin is mounted in the Agent's scope. Structured desktop operations return bounded JSON. Explicit capture adds one image block plus source and region metadata; visual-token use depends on the stored image and model route. A crop can reduce the returned image size without reducing the whole-window capture allocation.

#### KV Cache effect

Schemas remain stable for a loaded plugin. Reloading with different Office capabilities, UIA or capture enablement, or mutation settings changes the tool-schema prefix and can invalidate reuse from that point.

### Desktop operation results

#### What the model sees

Successful results render the canonical JSON object; capture also renders its durable image attachment. Failures retain typed error codes through the tool registry, including unavailable applications or capture targets, stale document or control ids, unsupported UIA actions, denied approval, output limits, and unknown write outcomes. Result data enters the existing tool/result Session record.

#### Token effect

Each completed call appends a result bounded by the configured acquisition limits and the existing tool-output retention policy. Approval requests and decisions use the existing approval service's recording behavior.

#### KV Cache effect

Tool results append to history without rewriting earlier messages. The model provider owns cache availability and eviction.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Interactive Windows session** — the worker requires ordinary desktop access; service sessions, different users or integrity levels, and locked-down COM policies can prevent attachment.
- **Office instance selection** — ROT attachment reaches one registered instance, not every Excel or Word instance. New Outlook and Office web applications are outside the classic COM path.
- **UIA availability** — custom-drawn applications and incomplete accessibility providers may expose few useful controls or block a request. PowerShell can replace an unavailable native backend, but both depend on application accessibility providers; optional OCR fallback covers successfully identified empty trees; other provider failures remain explicit.
- **Capture availability** — capture requires an interactive graphics session. Hidden, minimized, replaced, or resized targets may be refused; protected content may be excluded or blank. The SDR path does not provide HDR tone mapping. It has no screen-DC, PrintWindow, OCR, or cloud fallback.
- **Mutation recovery** — the connector has no filesystem snapshot or application transaction. Killing the worker cannot undo a completed UIA action, COM call, Excel event, Outlook draft, or clipboard replacement.
- **Other Windows capabilities** — MCP filesystem discovery, ReFS snapshots, and terminal changes belong to separate capabilities.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
