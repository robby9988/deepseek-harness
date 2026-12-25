---
description: "The native A2UI client renderer: the Chat card, the Right Workbench tab, the a2ui Markdown fence preview, the General settings row, and the 29-component surface view."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-a2ui

English | [中文](README.zh.md)

## Summary

One agent-authored interactive surface renders in three places that share one local state: inline in the Chat transcript, docked in the Right Workbench, and as the live preview of a settled `a2ui` Markdown fence. A General settings row switches every surface between the standard interactive card and a compact summary.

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

The Web bundle mounts the plugin and it needs no configuration. It registers the `a2ui` dictionaries, the `a2ui-surface` Conversation Node, the keyed Chat renderer, the Right Workbench tab type with its body and chip title, the `a2ui` Markdown fence layer, and the General settings row.

### Inline card, Workbench tab, and fence preview

The Chat card draws the surface where the agent created it. Its header pops the surface out into the Right Workbench or a floating panel, and the card then stands in for it with a compact strip that returns it to the chat. The docked tab draws the same surface and returns it to the chat from its own header. A settled `a2ui` fence renders as a live preview; while the document streams, or when the body is not a valid surface, the fence stays source.

### Simple mode

The General settings row switches every surface between the standard interactive card and a compact summary of the data model's scalar members. One surface can override the preference locally and return to it.

### Actions

An `event` action dispatches into the owning Session together with the edits the user has not committed yet. A refused dispatch keeps those edits and shows a dismissible localized notice, and a closed surface draws read-only. A fence preview has no surface to dispatch into, so it answers an event action with the same quiet notice.

<a id="understand-the-implementation"></a>
## Understand the implementation

### Source map

`src/index.ts` is the Host entry that configures the settings presentation. `src/client/index.ts` registers every browser seat. `src/client/renderer/` holds the surface shell, the component renderers, the table, the chart, and the render context. `src/client/surface-store.ts` owns the local state every presentation of one surface reads.

### Component catalog

The built-in catalog renders 29 component types: the layout family (Column, Row, Grid, Card, Section, Divider, Tabs, Modal, List), the display family (Text, Markdown, Badge, Metric, Progress, Status, Table, Chart, Code, Diff, Json, Callout), and the interactive family (Button, TextField, NumberField, Slider, CheckBox, Switch, ChoicePicker, DateTimeInput). Every component reads the same data model, resolves its dynamic values against it, and writes its edits through the shared store.

### One store per surface

The Chat card, the Workbench tab, and a fence preview read one store entry per surface identity inside one Session, so uncommitted edits, the docked location, the Simple override, the selected tab, and a table's sort and search agree across presentations.

-----

<a id="further-exploration"></a>
## Further Exploration

- [A2UI protocol library](../../util/a2ui-protocol/README.md) — the compiler, pointer engine, and expression evaluator every component reads.
- [a2ui seam](../../interaction/a2ui/README.md) — the durable surface projection and the action dispatch this package renders.
- [tool-a2ui](../../interaction/tool-a2ui/README.md) — the model-facing tools that create and update a surface.
- [Client group map](../README.md) — the browser packages this plugin registers into.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-a2ui`, whose model-visible schemas and results this package renders.

#### KV Cache effect

No direct invalidation; `dsh-tool-a2ui` owns the model-visible tool call and result, and a dispatched action reaches the model as that tool's steered user message.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **A fence preview cannot reach the agent** — an `a2ui` fence has no Host surface, so an event action inside it answers with a localized notice instead of dispatching.
- **Uncommitted edits do not survive a newer revision** — when the server publishes a new revision, the edits a presentation held are dropped rather than replayed.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
