---
description: "The device-control package group: the provider-neutral gateway that screens privacy, tiers risk, plans feedback, and audits device actions for Windows 11 and reserved mobile providers."
kind: "package-group"
---

# packages/device-control

English | [中文](README.zh.md)

## Summary

Device-control packages let a model inspect and operate a desktop or mobile device through one gateway. The gateway owns the privacy deny-list, risk tiers, approval flow, feedback planning, and audit records, so every provider shares the same safeguards. Mount the service beside one provider; mutations stay disabled until a deployment enables them.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

Mount the shared service and register exactly one provider per device identity.

| Package | Role | ctx key |
|---|---|---|
| [`device-control`](device-control/README.md) | Service Definition: provider registration, privacy and risk gateways, feedback planning, semantic XML | `ctx.deviceControl` |
| [`device-win32`](device-win32/README.md) | Service Provider: Windows 11 `win32:local` backed by isolated UIA, WGC capture/burst/OCR, input, and overlay helpers | registers on `ctx.deviceControl` |
| [`tool-device-control`](tool-device-control/README.md) | Consumer: four model-facing tools (`device_list`, `device_inspect`, `device_capture`, `device_act`) | registers on `ctx.tools` |

<a id="related-documentation"></a>
## Related documentation

- [Device control subsystem](../../docs/subsystems/device-control.md) — identifiers, targets, snapshots, the action union, and the gateway rules.
- [Approval subsystem](../../docs/subsystems/approval.md) — how high-risk device actions obtain a human decision.
- [Windows desktop connector](../connector/windows-desktop/README.md) — the existing Windows access plugin this gateway is built to replace for GUI control.

<a id="dev-note"></a>
## Dev Note

None.
