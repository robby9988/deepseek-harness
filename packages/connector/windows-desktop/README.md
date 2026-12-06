---
description: "Configure optional Windows desktop access to running Office documents, HTML and file clipboard data, and bounded system queries. Understand approvals, worker recovery, and native verification."
kind: "package-reference"
---

# @deepseek-ai/dsh-windows-desktop

English | [中文](README.zh.md)

## Summary

Read open Excel workbooks, including unsaved edits, and extract headings from open Word documents. Query Windows processes, the foreground window, hardware, and network configuration without running arbitrary commands. Optional writes fill Excel ranges, save classic Outlook drafts, or prepare HTML and file-list clipboard content after approval. Each Agent uses a dedicated PowerShell process; interruption discards its document references without closing the user's applications.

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

The worker uses built-in `powershell.exe` by default; `executable` can select Windows PowerShell 5.1 or PowerShell 7 on Windows. It requires the user's interactive session and access to the attached applications. It runs with the subprocess provider's desktop privileges, outside the restricted-token PowerShell sandbox. Enabling this plugin grants desktop read access beyond the workspace filesystem.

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

Approval happens inside each mutation executor. A missing approval service or channel, rejection, or cancellation prevents dispatch. Unloading the plugin cancels pending approval requests and prevents their writes from dispatching, even if an approval answer arrives later. Unloading or replacing the approval service also cancels writes that used that service, including approved requests still queued behind reads; desktop read tools remain available. A late answer from the previous service cannot authorize a new operation. The existing approval service records the request and decision in the Session. Excel edits, Outlook drafts, and clipboard writes require separate approval; none accepts an `approved` argument supplied by the model.

### Attached documents and clipboard content

List Excel or Word documents before reading or writing them. Each returned id belongs to that Agent and worker. Listing the same application again replaces its ids; a worker restart or closed document requires a fresh list. The connector uses the instance registered in ROT, which may differ from the foreground instance. A registration probe succeeding does not imply that the application is running; an unavailable instance produces an actionable failure.

Excel reads return raw `Value2` values, including serial numbers for dates. Writes require an exact rectangular matrix and accept literal JSON scalar values; formula-like strings, read-only workbooks, and ranges containing merged cells are rejected before assignment. A write does not call `Save`, and `saved:false` describes that action, not a guarantee against Office AutoSave or the user's own save. Excel events and recalculation may run. Word outlines scan at most `maxItems` paragraphs and disclose incomplete results through `truncated`; text truncation avoids splitting UTF-16 surrogate pairs.

Outlook explicitly selects plain-text format before saving a draft without sending it; the default Drafts folder may synchronize with the user's mail service. HTML clipboard writes require a plain-text fallback and use UTF-8 byte offsets. File clipboard writes carry existing local absolute file paths, not file handles or contents. Before preparing the file list, the connector checks the drive and each path segment; mapped network drives and reparse points, including symbolic links and junctions, are rejected. These checks describe the paths at preparation time; receiving applications resolve them again when they later consume the clipboard. The connector does not paste, press keys, or deliver messages; clipboard content remains available after the worker exits.

### Failure and recovery

A dispatched request's timeout, cancellation, malformed response, or transport failure stops the affected worker and waits for its managed process range to exit. Invalid UTF-8 is a protocol failure rather than replacement text in a successful result. Cancelling a queued request prevents dispatch without interrupting an active read. The next request after worker termination starts a fresh worker. A possibly dispatched write reports `WINDOWS_DESKTOP_OUTCOME_UNKNOWN`; inspect the target before retrying. No write is automatically retried or rolled back. Failure to confirm worker exit disables further requests for that worker and reports `WINDOWS_DESKTOP_CLEANUP_FAILED`.

The connector neither closes attached Office applications nor changes global `DisplayAlerts` settings. The [local subprocess provider](../../subprocess/subprocess-local/README.md) owns Job Object support, environment scrubbing, termination, and any documented containment fallback; this plugin does not upgrade those guarantees.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host validates tool arguments, acquires approval, and sends JSON lines to an Agent-owned STA worker. A short encoded bootstrap reads the fixed script over stdin, avoiding Windows command-line length limits. The script accepts only fixed operations and CIM projections. COM and foreground-window access use a small in-process .NET interop definition; no additional C++/Rust build tools, kernel driver, or native package is required.

JSON decoding preserves strings, including timestamp-looking text. It uses `ConvertFrom-Json -DateKind String` when available and otherwise the framework JSON reader in the interop type. The compatibility path initializes that type at worker startup; newer PowerShell versions defer initialization until a desktop operation needs it.

The worker preserves exact document COM references between calls and releases transient references after each operation. The existing persistent PowerShell tool remains independent: its interactive PTY and user-entered commands do not carry the desktop protocol or document state. Plugin and Agent disposal join worker termination before releasing owned resources.

| Source | Responsibility |
|---|---|
| [tools.ts](src/tools.ts) | Tool schemas, argument limits, and mandatory mutation approval. |
| [worker-client.ts](src/worker-client.ts) | Serial requests, byte limits, deadlines, and process recovery. |
| [script.ts](src/script.ts) | Allowlisted Office, clipboard, and CIM operations. |
| [clipboard.ts](src/clipboard.ts) | CF_HTML byte framing. |

Package tests cover the real Loader and Session tool pipeline with external process/model fixtures. The native Windows smoke is read-only, runs in the blocking native test job in [Windows CI](../../../.github/workflows/ci-windows.yml), and self-skips elsewhere. The same blocking job also selects the PowerShell protocol tests, which execute the actual script with mock Office/CIM objects. On Windows, these tests require the built-in Windows PowerShell 5.1 and also exercise PowerShell 7 when available. Real Office attachment, clipboard persistence, permission differences, and user dialogs still require Windows acceptance checks; these tests do not establish the roadmap's latency targets.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Tools](../../core/tools/README.md) — execution, canonical results, and presentation.
- [User approval](../../interaction/user-approval/README.md) — recorded approval decisions.
- [Subprocess](../../subprocess/subprocess/README.md) — managed process lifetime.
- [Microsoft Office automation](https://learn.microsoft.com/en-us/previous-versions/office/troubleshoot/office-developer/use-visual-c-automate-run-program-instance) — running-instance selection and ROT registration.
- [HTML clipboard format](https://learn.microsoft.com/en-us/windows/win32/dataxchg/html-clipboard-format) — UTF-8 offsets and fragment framing.

<a id="model-experience"></a>
## Model Experience

### Installed desktop tools

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-windows-desktop) describes the available operations. Office schemas appear only for registered applications; mutation schemas additionally require `enableMutations`. The plugin adds no system-prompt section.

#### Token effect

The registered schemas contribute context only while this plugin is mounted in the Agent's scope. Results contain bounded JSON records, cell matrices, headings, or operation receipts; desktop screenshots are not acquired.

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
- **Mutation recovery** — the connector has no filesystem snapshot or Office transaction. Killing the worker cannot undo a completed COM call, Excel event, Outlook draft, or clipboard replacement.
- **Discovery and native desktop control** — MCP filesystem discovery, ReFS snapshots, UIA, OCR, background capture, notifications, and terminal changes belong to separate capabilities.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
