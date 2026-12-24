---
description: "The model-facing render_ui and update_ui tools over the A2UI surface seam, for users and maintainers composing or debugging agent-authored interfaces."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-a2ui

English | [中文](README.zh.md)

## Summary

`render_ui` renders one interactive surface in the conversation and can hold the call until the user triggers an action; `update_ui` changes or closes a surface the Session already retains. Both read and write through `ctx.a2ui`, and the browser Client renders the surface and dispatches the action back into the agent.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Compose this plugin with `ctx.a2ui` when the model should collect input, confirm a plan, or show structured results the user can act on. Without the A2UI seam the tools are not registered.

The shipped Web presets mount the plugin beside `tool-ask-user`. To change the wait bound or the placement a call gets without one, set the row's `config`:

```yaml
- id: tool-a2ui
  name: '@deepseek-ai/dsh-tool-a2ui'
  config:
    maxWaitTimeoutSeconds: 300
    defaultPlacement: inline
```

This is a plugin row, not a top-level `--patch` entry. `maxWaitTimeoutSeconds` bounds the `timeoutSeconds` argument of a waiting `render_ui` call, and `defaultPlacement` supplies the placement when the model names none.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<a id="understand-the-implementation/source-map"></a>
### Source map

`src/index.ts` holds the Cordis row, the two `defineTool` definitions, and the two factories that build them. `src/model-input.ts` reads the model-submitted surface JSON into the compile input the seam accepts.

<a id="understand-the-implementation/consumer-role"></a>
### Consumer role

This package is the Consumer of the `ctx.a2ui` capability seam. It owns the model-facing tool schemas, the argument bounds, the structural reading of a submitted surface, and the conversion of a rejected surface into an argument failure the model can correct; the seam owns compilation, the durable projection, and the foreground wait.

<a id="understand-the-implementation/result-rendering"></a>
### Result rendering

Each tool declares a canonical output schema, one-line Native rendering, and bounded presentation metadata. A waiting `render_ui` call returns the dispatched action, a pending result, or the rendered surface.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-a2ui) — the generated `render_ui` and `update_ui` schemas.
- [a2ui package](../a2ui/README.md) — the seam these tools consume.
- [Interaction group map](../README.md) — adjacent approval and question surfaces.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The tool catalog records the [`render_ui` and `update_ui` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-a2ui). The model chooses a surface id, a title, and either a nested `tree` or a flat `root` plus `components`; `waitForAction` and `timeoutSeconds` add the foreground wait. An update sends at least one change or `close`.

#### Token effect

Fixed schema cost on every request where the tools are visible.

#### KV Cache effect

Prefix-stable while the definitions and their visibility are unchanged. Plugin lifecycle or scoped restrictions may invalidate reuse from these schemas.

### Tool-call history and result

#### What the model sees

A call that does not wait returns `{"status":"rendered","surfaceId":"<id>","placement":"<placement>","componentCount":<n>}`. A waiting call returns the same fields with `status` `action` and the dispatched action as compact JSON, or `status` `pending` when the window closes. An update returns `{"status":"updated","surfaceId":"<id>","revision":<n>,"componentCount":<n>}` or `{"status":"closed","surfaceId":"<id>"}`. A rejected surface returns one argument violation per rejected property, and a member the readers cannot shape returns one violation naming its path.

#### Token effect

Arguments grow with the component tree and data model; results stay one line plus the dispatched action.

#### KV Cache effect

Append-only: the call and its result enter the history once. A surface rendered without a wait adds nothing further until the user acts, and a later action arrives as its own user message.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A waiting call that times out leaves the surface active, so a later action reaches the model as an ordinary user message rather than as this call's result.
- A call without a live agent fails as an unavailable context; no headless fallback renders the surface.

<a id="dev-note"></a>
### Dev Note

Run `pnpm run test packages/interaction/tool-a2ui` after changing the schemas or the argument bounds; the package's own specs cover both tools end to end against the real registry.
