---
description: "Windows 11 device-control provider (win32:local) registering isolated UIA, WGC capture/burst/OCR, UIPI-gated input, and WDA_EXCLUDEFROMCAPTURE overlay workers on ctx.deviceControl."
kind: "package-reference"
---

# @deepseek-ai/dsh-device-win32

English | [中文](README.zh.md)

## Summary

Mount this provider alongside [`@deepseek-ai/dsh-device-control`](../device-control/README.md) to expose the local Windows 11 desktop as `win32:local`. It isolates blocking UI Automation, Windows Graphics Capture, local `Windows.Media.Ocr`, Tier-2 window messages, Tier-3 `SendInput`, and `WDA_EXCLUDEFROMCAPTURE` HUD overlays inside disposable host-local Node helper processes, plus a read-only PowerShell window enumerator. Non-Windows hosts exit cleanly without registering a provider.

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

Enable the provider after mounting `device-control` and `tool-device-control`. Dangerous capabilities (`ocr`, `input.allowTier2PostClick`, `input.allowTier3SendInput`, `overlay`, `desktopDrive`) stay disabled until opted in.

```yaml
- name: '@deepseek-ai/dsh-device-control'
  config:
    enableMutations: true
- name: '@deepseek-ai/dsh-device-win32'
  config:
    capture:
      enabled: true
    ocr:
      enabled: false
    input:
      allowTier2PostClick: false
      allowTier3SendInput: false
    overlay:
      enabled: false
      theme: day
    desktopDrive: false
```

The [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-device-win32) lists every accepted field and limit. Invalid cross-field combinations (`uia.maxScanNodes < uia.maxNodes`, `ocr.fallbackForEmptyTree` without `ocr.enabled`, invalid BCP-47 `ocr.language`, empty or NUL `allowedPostClickClasses` entries) fail at load with `DEVICE_INVALID_ARGS`.

### Lifecycle and workers

On Windows, the plugin requires `ctx.subprocess.supportsHostNodeWorkers` and probes UIA, capture (when enabled), and OCR (when enabled) before calling `ctx.deviceControl.registerProvider(provider)`. Separate disposable worker kinds prevent synchronous UIA, WGC capture/burst/OCR, and input/overlay calls from blocking the Host event loop or each other. Uncertain transport failures during a mutating action fail closed with `DEVICE_OUTCOME_UNKNOWN` without automatic retry.

### Read-only desktop drive

Set `desktopDrive: true` to mirror accepted `device_inspect` results into `desktop:\windows\<decimal HWND>\tree.json` inside persistent PowerShell sessions. Any subsequent `device_act`, expiry, or owner disposal invalidates the cache.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`Win32DeviceProvider` assigns compact numeric `shortId` strings (`"1".."N"`) per snapshot and keeps the private `shortId -> UiaElementId` map inside the provider for single-use consumption on `act`. Password controls always redact `name` and `state` to empty strings and populate `sensitiveRects` for WGC masking before encoding.

`capture_burst` reads burst and Set-of-Mark budgets directly from `ctx.deviceControl.config`, passes the per-target `prevEndHash`, persists non-static PNG composites through `ctx.attachments.saveImage`, and translates native codes (`INPUT_UIPI_BLOCKED`, `INPUT_INTERRUPTED_BY_USER`, `CAPTURE_TOCTOU_RETRY_REQUIRED`, `UIA_STALE_SNAPSHOT`) into typed `DeviceControlError` codes.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device control subsystem](../../../docs/subsystems/device-control.md) — shared gateway vocabulary, privacy deny-list, risk tiers, and feedback planning.
- [Device control tools](../tool-device-control/README.md) — the four model-facing tools mounted over `ctx.deviceControl`.
- [Windows desktop connector](../../connector/windows-desktop/README.md) — Office COM, clipboard, CIM queries, and notifications retained separately from GUI control.

-----

<a id="model-experience"></a>
## Model Experience

### Snapshot IDs and feedback

#### What the model sees

This provider registers no tools and adds no system-prompt text. Models see its snapshots, masked screenshots, and post-action burst segments only through [`@deepseek-ai/dsh-tool-device-control`](../tool-device-control/README.md) after gateway screening, using compact numeric `shortId` identifiers (`"1"`, `"2"`, ...) relative to the window with `norm1000` coordinates and redacted password entries.

#### Token effect

Numeric IDs keep `<device_state>` XML shorter than raw native runtime IDs.

#### KV Cache effect

None directly; the gateway and tool consumer own XML formatting and tier selection.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Reserved mobile actions (`touch_tap`, `touch_swipe`, `touch_long_press`, `device_key`, `launch_app`) always reject with `DEVICE_UNSUPPORTED_ACTION`.
- Window enumeration uses a fixed PowerShell `-MTA` helper rather than a native addon export.
- Local `Windows.Media.Ocr` requires Windows package identity and an installed recognition language.
- Higher-integrity target windows are rejected by UIPI with `DEVICE_UIPI_BLOCKED`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
