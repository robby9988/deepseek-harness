---
description: "Device-control gateway for deployments that let a model inspect and operate Windows 11 or reserved mobile targets through registered providers, with privacy screening, risk-tiered approval, and compact XML feedback."
kind: "package-reference"
---

# @deepseek-ai/dsh-device-control

English | [中文](README.zh.md)

## Summary

Mount this service to let a model inspect and operate a device through one registered provider. Every read and write passes a configurable privacy deny-list, every write passes deterministic risk tiers, and high-risk actions wait for a human decision with a bilingual explanation before the provider runs them. The service returns compact XML and plans how much visual feedback the model receives. It registers no tools and ships no provider.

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

Mount the service beside a provider plugin in a Cordis composition; the provider injects `deviceControl` and calls `ctx.deviceControl.registerProvider(provider)`.

### When to choose it

Choose this package when a deployment wants model-driven desktop or mobile control with host-enforced privacy and approval. Avoid it when the task only needs Office documents, clipboard access, or system queries; [`windows-desktop`](../../connector/windows-desktop/README.md) owns those. Reads work without `ctx.approval`; writes require it for high-risk actions and fail closed when it is absent.

### Minimal configuration

Mutations are disabled by default; enable them explicitly. Every other field has a default.

```yaml
- name: '@deepseek-ai/dsh-device-control'
  config:
    enableMutations: true
```

| Field | Default | Meaning |
|---|---|---|
| `enableMutations` | `false` | Allow device actions; high-risk actions still require approval |
| `privacy.blockedApps` | `1password`, `bitwarden`, `keepass`, `keepassxc`, `credentialuibroker`, `consent`, `lockapp` | Application identifiers the gateway refuses; matched case-insensitively by substring |
| `privacy.blockedWindowClasses` | `Credential Dialog Xaml Host`, `Windows.UI.Core.CoreWindow.CredentialUI` | Win32 window classes the gateway refuses |
| `privacy.blockedPackages` | `banking`, `authenticator`, `passwordmanager`, `password.manager`, `1password`, `bitwarden`, `keepass` | Mobile package patterns the gateway refuses, including for `launch_app` |
| `privacy.maskPaddingPx` | `4` | Padding around every password or sensitive control before masking, `0..64` |
| `risk.autoApproveLowRisk` | `true` | Approve low-risk semantic actions automatically; `false` routes every action to a human |
| `risk.highRiskKeywordsEn` | `pay`, `transfer`, `checkout`, `delete`, `remove`, `format`, `send`, `publish`, `submit`, `install`, `uninstall`, `grant`, `sign out` | English keywords that raise semantic actions to high risk |
| `risk.highRiskKeywordsZh` | `支付`, `付款`, `转账`, `下单`, `购买`, `删除`, `清空`, `格式化`, `发送`, `发布`, `提交`, `安装`, `卸载`, `授权`, `退出`, `修改密码` | Chinese keywords that raise semantic actions to high risk |
| `risk.highRiskApps` | messaging, mail, browser, terminal, settings, and Explorer executables | Applications on which semantic actions always require approval |
| `burst.quietMs` | `250` | Unchanged milliseconds that end a burst early; shorter than `maxObserveMs` |
| `burst.maxObserveMs` | `1200` | Longest burst observation after an action |
| `burst.minKeyframeGapMs` | `150` | Minimum spacing between two recorded keyframes |
| `burst.maxKeyframes` | `5` | Maximum keyframes one burst records |
| `burst.minDirtyRatio` | `0.0005` | Smallest changed-pixel fraction that counts as a dirty frame |
| `burst.maxAlignedHamming` | `4` | Perceptual-hash distance treated as the same frame |
| `feedback.minNamedNodesForTreeOnly` | `1` | Named non-root controls a tree needs before it can carry feedback without an image |
| `feedback.maxTreeOnlyDirtyPct` | `15` | Changed-pixel percentage that still allows tree-only feedback when every dirty box maps to a changed control |
| `feedback.fullAnchorDirtyPct` | `55` | Changed-pixel percentage above which feedback requires an anchor image |
| `feedback.treeDiffCoverTolerancePx` | `16` | Pixels a changed control box may expand by to cover a dirty visual box |
| `feedback.somMaxBadges` | `40` | Maximum numbered badges one feedback image carries |
| `feedback.maxTextChars` | `32768` | Maximum characters of any text field in model-visible XML |

An invalid mount fails at load with `DEVICE_INVALID_ARGS`: empty list entries, `quietMs` not shorter than `maxObserveMs`, or `maxTreeOnlyDirtyPct` above `fullAnchorDirtyPct`.

### Provider registration

A provider implements `DeviceProvider`: `deviceId`, `displayName`, `capabilities`, `listTargets`, `inspectTree`, `capture`, `act`, `observeShadow`, and an optional `interrupt(reason)`. Registration reserves the device identity until the returned disposer runs; a second registration of the same identity throws, and a provider plugin that unloads releases its identity. Providers read burst and feedback budgets from `ctx.deviceControl.config`.

### Reads

`listDevices()` reports registered providers. `listTargets(deviceId, signal)` omits denied targets. `inspect({ deviceId, targetId }, signal)` returns the snapshot, its `<device_state>` XML, and the `sensitiveMaskRects` a provider must mask in any image. `capture` returns one redacted image and `observeShadow` returns a change summary without model-visible output; both apply the deny-list first.

### Actions

Call `act({ deviceId, target, snapshotId, action, baseline?, steeringEpoch?, previewAttachment?, explicitVisual?, explicitSom? }, { agent, callId, toolName, signal })`. The service checks `enableMutations`, applies the deny-list, evaluates risk against `baseline`, and for `L2-high-risk` registers a `PendingApprovalContext` under `callId` (readable through `pendingApprovalOf`, carrying `previewAttachment` when supplied) while `ctx.approval` decides. `advanceSteeringEpoch(agent, reason)` supersedes every plan made under the earlier epoch; pass the planned epoch as `steeringEpoch` so an already-superseded queued action fails with `DEVICE_SUPERSEDED_EPOCH` before any prompt, and an action whose epoch advances during approval fails the same way before dispatch. Each finished action emits `device-control/action` with a `DeviceActionAuditRecord` and returns the feedback tier, `<action_feedback>` XML, tree diff, visual observation, and redacted segment images.

#### Risk rule table

`evaluateActionRisk` returns the first matching rule; every rule except `semantic-safe` yields `L2-high-risk`.

| Order | Condition | Rule |
|---|---|---|
| 1 | Snapshot continuity is `external_drift_detected` | `external-drift` |
| 2 | `post_click` | `tier2-bounded-message` |
| 3 | `pointer_click`, `pointer_drag`, `pointer_scroll`, `key_combo`, `type_text` | `tier3-foreground-input` |
| 4 | `launch_app` | `mobile-launch-app` |
| 5 | `touch_tap`, `touch_swipe`, `touch_long_press` | `mobile-gesture-unverified` |
| 6 | `device_key` | `mobile-device-key` |
| 7 | `window_op` with `op: 'close'` | `window-close` |
| 8 | `invoke`, `set_value`, `toggle`, or `select` addresses a node or item absent from the snapshot | `unresolved-control` |
| 9 | The same actions address a password or sensitive control or item; the typed value is redacted from the prompt | `sensitive-control` |
| 10 | The same actions target a `risk.highRiskApps` application; entries of three characters or fewer match only the whole identifier or a dot segment | `high-risk-app` |
| 11 | The same actions match a keyword in the node name, an ancestor name, the window title, or the `set_value` text | `high-risk-keyword` |
| 12 | `risk.autoApproveLowRisk` is `false` | `manual-approval-policy` |
| 13 | `scroll`, `expand_collapse`, other `window_op` values, and unmatched semantic actions | `semantic-safe` (`L1-low-risk`) |

The approval copy has four parts in English and Chinese: the target app and window, the exact human action, the triggered rule with its consequence, and the control mode. Foreground input states that pressing Esc twice stops it. A value typed into a password or sensitive control appears as `[redacted secret]` so the persisted `approval/asked` event never carries the secret.

#### Feedback tiers

| Tier | Condition | Images |
|---|---|---|
| `L0` | Continuity `aligned`, dirty percentage at most `maxTreeOnlyDirtyPct`, and every dirty box lies inside a changed control box expanded by `treeDiffCoverTolerancePx` | none |
| `L1` | Dirty percentage at most `fullAnchorDirtyPct` and the `L0` conditions fail | ROI strip |
| `L2` | External drift, fewer named controls than `minNamedNodesForTreeOnly`, or dirty percentage above `fullAnchorDirtyPct` | anchor image |
| `L3` | `explicitVisual: 'full'` or `explicitSom: false` | full refresh |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The service keeps three pieces of state: a `Map` of registered providers keyed by `DeviceId`, a `WeakMap` of steering epochs keyed by `Agent`, and a `Map` of pending approval contexts keyed by `ToolCallId`. Provider registration and the approval dependency are Cordis effects scoped to the service, so a provider plugin or `ctx.approval` that unloads releases its registration or aborts every in-flight approval through one `AbortController` per dependency generation.

Risk evaluation is a pure function of the target, action, planned snapshot, continuity, and resolved settings; it never reads model-supplied flags. Control modes follow the action family: semantic actions run in the background through the accessibility tree, `post_click` through a window message, pointer and keyboard actions in the foreground, and mobile actions on a virtual or primary display.

XML rendering escapes `&`, `<`, `>`, quotes in attributes, removes NUL, normalizes line breaks, and truncates without splitting a surrogate pair. Layout-only `custom` wrappers collapse before rendering and their descendants are re-parented to the nearest kept ancestor.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device control subsystem](../../../docs/subsystems/device-control.md) — the vocabulary and gateway rules with the generated Cordis API.
- [Approval subsystem](../../../docs/subsystems/approval.md) — the request and outcome vocabulary behind high-risk device actions.
- [Device-control group map](../README.md) — this package's role in the group.
- [Windows desktop connector](../../connector/windows-desktop/README.md) — the existing Windows access plugin this gateway is built to replace for GUI control.

-----

<a id="model-experience"></a>
## Model Experience

### Device state and action feedback XML

#### What the model sees

A tool consumer that returns this service's XML gives the model one `<device_state>` element per inspection and one `<action_feedback>` element per action. Control names are marked as untrusted screen text, coordinates use `norm1000` thousandths of the target, and password fields appear only as masked entries.

##### Device state

```markdown
<device_state coord="norm1000" untrusted_screen_text="escaped" kind="windows-desktop" app="Notepad" window="Untitled - Notepad" seam="aligned" snapshot="snap-1" nodes="2">
<ui_tree>
<grp id="w" name="Root" box="0,0,1000,1000"/>
<btn id="b" name="Save" box="120,40,80,200" parent="w"/>
</ui_tree>
</device_state>
```

##### Action feedback

```markdown
<action_feedback tier="L0" action="invoke" result="Invoked &quot;Save&quot;">
<tree_diff changed="1" union="120,40,80,200">
<change kind="state" id="b" role="button" name="Save" box="120,40,80,200"/>
</tree_diff>
<visual segments="0" quiet="true" dirty="0" observed_ms="100"/>
</action_feedback>
```

#### Token effect

One control renders as one short line with an identifier, a name, and a box; layout-only wrappers are pruned and names are truncated at `feedback.maxTextChars`. Tree-only `L0` feedback carries no image, so an action whose visible change maps to a control costs only the diff lines and the visual summary.

#### KV Cache effect

Identifiers are stable across snapshots of the same target and lines keep a fixed attribute order, so unchanged controls produce byte-identical prefixes. Feedback arrives as a new message rather than rewriting earlier device state, and image attachments are omitted at `L0`, which keeps the earlier prefix reusable and limits KV-cache breaks to the message that carries a new image.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- No provider ships with this package; the Windows 11 provider, the tool consumer, and the approval detail card are separate packages.
- Mobile kinds, metadata, and actions are reserved vocabulary without a runtime provider; every mobile gesture requires approval because no semantic verification exists yet.
- Audit records travel on the action result and the `device-control/action` event; a durable Session event is deferred until the consumer that persists it lands.
- Risk keywords match by substring in both languages, so a control named "Payment settings" requires approval while "Save" does not; refine the lists per deployment.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
