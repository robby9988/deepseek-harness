# Enable Windows desktop automation

English | [中文](windows-automation.zh.md)

This guide combines the optional Windows desktop, PowerShell discovery, filesystem recovery and terminal adapters. The standard profile remains unchanged until you select the overlay. Use a Windows checkout or distribution containing the matching signed native artifacts; a Linux cross-check does not produce a runnable Windows installer.

## Start with the optional composition

From a Windows checkout, select the standard Web profile and its [Windows overlay](../../../apps/cli/config/examples/windows-automation.cordis.yml):

```powershell
dsh web --patch "$PWD/apps/cli/config/examples/windows-automation.cordis.yml"
```

Select **Standard** for the session. This example replaces the complete shipped Standard preset declaration, preserving its other tools and changing its PowerShell row; Creator, PTC and Minimal retain their own definitions. The patch format does not merge nested `config.plugins` lists. If you have customized Standard, merge the changed rows into your own complete declaration before using the example. Do not stack the MCP-only and Windows automation overlays: each mounts one terminal service.

The overlay enables Office discovery, approval-gated desktop writes, bounded UI Automation with PowerShell fallback, the read-only `desktop:` and `mcp:` PowerShell providers, scoped file checkpoints and optional NTFS companion metadata. It selects the existing terminal backend's PowerShell dialect; the local subprocess provider creates its ConPTY relay inside the native Job before the shell starts. The example requires that native Job owner and caps its aggregate memory at 4 GiB, processes at 64 and CPU rate at 8000/10000. Tune these deployment budgets for the workspace.

Existing session sandbox and approval policies remain in effect. If another optional overlay already mounts terminals or the persistent `pwsh` tool, combine their settings into one composition instead of mounting duplicate services. The plain-pipe fallback applies only when PTY allocation is known to be unavailable before any command executes; the retained `pwsh-sandbox` provider supplies its sandboxed `ctx.shell`. It uses fresh shell state and does not provide either virtual drive.

Each MCP server still needs `toolLoading: search` to avoid eager tool schemas. The overlay does not authorize or reconfigure existing servers. Follow the [MCP PowerShell guide](mcp-pwsh.md) for discovery, explicit schema reads and later-step invocation. `trustedReadOnlyTools` is empty by default; only an administrator-reviewed exact server/raw-tool pair can skip the bridge's additional one-shot approval. Existing policy, guards and audit always remain active.

## Read desktop structure before capturing pixels

Use `windows_desktop_query` to identify an HWND and process, then `windows_uia_snapshot` to acquire a bounded tree. With `desktopDrive: true`, the accepted result is mirrored into the calling Agent's next persistent PowerShell command:

```powershell
Get-ChildItem desktop:\windows
$tree = Get-Content desktop:\windows\42\tree.json -Raw | ConvertFrom-Json
$tree.nodes | Where-Object { $_.name -like '*Save*' } | Select-Object id, name, patterns, bounds
```

Use the decimal HWND returned by navigation; `42` is only an example. This is a read-only cache of one accepted observation, not a live operating-system mount. Refresh with `windows_uia_snapshot`. New observations, any UIA action, expiration, worker restart or owner disposal invalidate the corresponding identities. The PowerShell cache also expires; transferring it does not extend its lifetime. Invoke and SetValue remain ordinary approval-gated tools using snapshot/element IDs, never selector strings supplied by a shell.

Office tools attach to existing Excel and Word objects and expose only installed applications. They can inspect unsaved documents, read bounded ranges, extract Word outlines, and create Outlook drafts. Clipboard writes support Unicode text, CF_HTML and file-drop lists. The implementation does not send Outlook mail; Office AutoSave, synchronization and add-ins may still persist approved changes. A filesystem checkpoint does not undo Office, clipboard or external application state.

## Enable native visual and notification extensions

Set `windows-desktop.capture.enabled: true` after installing the matching native addon and configuring an attachment store and image-capable model route. `windows_capture_window` captures an explicitly identified window or crop without bringing it to the foreground. Occlusion support does not guarantee useful frames for minimized windows, protected content, inaccessible processes or unsupported drivers.

Set `windows-desktop.ocr.enabled: true` only after the application has Windows package identity and an installed recognition language. `windows_ocr_window` uses local `Windows.Media.Ocr`, returning text and word rectangles without uploading capture bytes. It is a CPU-compatible path; it does not claim the NPU-only Windows AI OCR API works on every machine. Missing identity or language support is an explicit capability failure; disable this option and retain UIA or enable the existing visual capture tool. No failed desktop action is automatically replayed through a different backend. With both UIA and OCR enabled, `ocr.fallbackForEmptyTree: true` optionally adds local OCR after a successful empty UIA tree; failed desktop actions are never replayed through OCR.

The [optional Windows identity packaging guide](../../../apps/desktop/windows-identity/README.md) provides the sparse-package builder and explicit notification-consent application. Normal installations do not enable the OS feature or grant notification access automatically. After installing that package and granting consent, set `notifications.enabled: true`. Without permission the listener is inactive.

Notifications emit typed `windows-desktop/notification` events. To wake an Agent, configure both `notifications.forwardToSession` with an already-live Session ID and `notifications.appIds` with exact allowed AppUserModelIDs. `maxForwardsPerMinute` bounds automatic input. Forwarded text is marked untrusted and enters ordinary follow-up processing; tool approvals still apply. The connector does not automatically send messages or create arbitrary new sessions. Disable forwarding to consume events only through a deployment-owned workflow.

## Recover file edits

With checkpoints enabled on both `fs-sandbox` and `tool-fs`, `write`, `edit` and `apply_patch` capture original bytes or original absence under a live Agent owner. `file_history` lists and restores that owner's retained checkpoints. Eligible ReFS files use block cloning; unsupported volumes or ranges use a bounded copied backup. Oversized fallback captures reject before the protected mutation.

Restoration checks current file identity/version and write permissions, then restores files sequentially. Concurrent external edits can produce conflicts; inspect the report before retrying. This is not a multi-file atomic transaction, a crash-durable snapshot, a whole-volume backup, or protection for arbitrary shell and COM writes. Other direct filesystem consumers must use the capture API when checkpoints are required. Session/plugin disposal and retention limits remove temporary history.

Optional `file_metadata` stores a bounded summary/index ID in the fixed NTFS stream namespace. Reads distinguish missing, present and stale content by checking the main stream's digest. Metadata remains untrusted, disposable cache data and is outside checkpoint history. Copies, replacements or non-NTFS destinations can discard it.

## Select advanced integrations

| Capability | Explicit setting | Boundary |
|---|---|---|
| Indexed filenames | Absolute `tool-fs-search.everythingExecutable` pointing to installed `es.exe` | Optional Everything IPC; unsupported queries, failures and empty candidates fall back to ripgrep; `glob` with `fresh: true` always traverses live files |
| Elevated commands | Persistent PowerShell `enableSudo: true` | Windows native inline mode, explicit full-access session policy and one-shot approval; UAC still applies and elevated shells start fresh |
| Projected resources | [fs-projfs](../../../packages/fs/fs-projfs/README.md), `enabled: true`, a fresh `mountRoot` and bounded immutable resources | Windows optional ProjFS feature must already be enabled; actual enumeration and hydration, no automatic mount of all MCP resources |
| Windows Agent Connectors | [mcp-windows-registry](../../../packages/mcp/mcp-windows-registry/README.md), selected names with exact command/argument pins | Preview ODR JSON stdio interface; no automatic server registration, installation, credential expansion or trust |

Everything can be stale even when individual returned files still exist; use a live traversal when completeness matters. Content search continues to use ripgrep. ProjFS pre-operation callbacks reject changes to projected resources, but ProjFS does not supply pre-create or ADS notifications; local extra files and cached bytes after unmount are not a read-only security boundary. Original configured resource data remains immutable.

## Validate on the target Windows machine

Run the focused Windows native tests after building the matching binaries. Native tests keep their platform checks; a Linux skip is not a pass. The package READMEs list their exact verification commands. The [MCP discovery benchmark](../../../benchmarks/mcp-tool-discovery/README.md) exercises 50 tools and measures initial serialized context bytes and a token estimate, separately from provider-billed tokens.

| Acceptance scenario | Required observation |
|---|---|
| Unsaved Excel report → structured read → approved clipboard write | Existing document is used, bounded values and CF_HTML preserve content, no unsolicited send/save |
| Multi-file edit → deliberate failure → `file_history` restore | Supported captures precede writes, conflicts are reported, restored content matches the original for each successful item |
| Notification → allowed live Session → draft | Permission revocation stops the listener; only allowed applications forward; outgoing actions still wait for approval |
| ConPTY and process failure | Progress updates render, cancellation empties the owned process range, allocation/cleanup failures remain explicit |
| ReFS and ordinary NTFS | Clone eligibility and fallback limits hold on the actual volumes; collect timing rather than assuming a fixed threshold |

The roadmap targets of 75% provider-token reduction, 80% fewer screenshots, 500 ms desktop actions, 15 ms pipe P95 and 50 ms directory recovery capture require measured Windows workloads. Implemented mechanisms and portable tests do not establish these performance results. ReFS block cloning is file- and range-based; neither zero allocation nor atomic directory rollback is promised.
