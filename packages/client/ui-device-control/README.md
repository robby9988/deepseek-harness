---
description: "Web presentation for device-control tool calls (`device_list`, `device_inspect`, `device_capture`, `device_act`) and structured risk-gated approval cards."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-device-control

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-device-control` renders the four device-control tool calls in the Chat transcript and formats high-risk `device_act` approval prompts through the shared approval card. Each tool row derives its badges, metadata, redacted image gallery, and structured XML or JSON disclosure strictly from durable call and result records, so transcript replay stays deterministic without contacting any live device. Mount it in Web compositions alongside `ui-tool`, `ui-approval`, and `ui-attachment`.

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

The Web bundle mounts this plugin alongside `ui-tool`, `ui-approval`, and `ui-attachment`. No user configuration is required; the renderers remain idle until a Session contains a device-control tool call or a pending `device_act` approval.

### Device tool rows

Keyed views claim `device_list`, `device_inspect`, `device_capture`, and `device_act` in `tool.call.toolview`. Collapsed rows match the shared secondary ToolRow height and show compact read-only status tags for the feedback tier (`L0`–`L3`), high-risk classification, external drift warnings, masked privacy regions, and UI tree node counts. Expanding a row reveals target and channel metadata, redacted screenshots through the shared `conversation.images.content` gallery with lightbox support, and the bounded structured XML or JSON output. Collapsed summaries never echo typed values from `set_value` or `type_text`.

### Structured approval cards

A priority-0 entry in `conversation.composer` matches pending approvals whose `toolName` is `device_act` ahead of the generic approval adapter, without replacing `conversation.approval.detail` for shell or terminal approvals. When the host supplies its four-part numbered bilingual `displayReason`, the adapter places the host-redacted action in the card title, places the target application and risk reason in the visible description, and attaches the control-channel and Esc×2 hardware kill-switch notice to the amber risk popover. Unstructured reasons fall back to the plain headline layout.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The `/client` entrypoint exports only `apply`, `inject`, and TypeScript prop types. Presentation state derives purely from durable tool blocks and the host-supplied `PendingApproval` snapshot.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Inert Host Loader entry |
| [`src/client/index.ts`](src/client/index.ts) | Registers dictionaries, four keyed `tool.call.toolview` entries, and the priority-0 `conversation.composer` approval adapter |
| [`src/client/device-model.ts`](src/client/device-model.ts) | Pure defensive narrowing for tool args, `presentationMeta`, durable image attachments, and four-part numbered approval copy |
| [`src/client/DeviceToolRow.tsx`](src/client/DeviceToolRow.tsx) | Compact expandable row with read-only `Tag` badges, metadata strip, `conversation.images.content` gallery, and bounded payload disclosure |
| [`src/client/DeviceApprovalPanel.tsx`](src/client/DeviceApprovalPanel.tsx) | Structured `conversation.approval.card` adapter for `device_act` approvals |
| [`src/client/locales.ts`](src/client/locales.ts) | Eight-language UI copy dictionaries under the `deviceControl` namespace |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages for the surrounding slot registrations and the Host gateway whose outputs this package renders.

- [Device control subsystem](../../../docs/subsystems/device-control.md) — gateway architecture, privacy redaction, risk tiers, and feedback levels.
- [tool-device-control](../../device-control/tool-device-control/README.md) — model-facing tools and persisted `presentationMeta` fields.
- [ui-approval](../ui-approval/README.md) — shared `conversation.approval.card` Factory and warning popover.
- [ui-attachment](../ui-attachment/README.md) — shared `conversation.images.content` gallery and lightbox.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package only renders durable tool records and host approval prompts in the browser and contributes no model-visible input.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define the current browser presentation scope for device-control calls.

- **Result-only history pages fall back to the generic row** — keyed `tool.call.toolview` dispatch requires the paired tool call in the active runtime window; paged results without their call header render through the generic fallback.
- **Unstructured approval reasons use a single headline** — when a custom provider or policy supplies a `displayReason` outside the four-part numbered layout, the approval card renders it directly as the headline without synthesizing a risk popover.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
