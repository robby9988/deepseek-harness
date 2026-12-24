---
description: "The ctx.a2ui surface seam: the catalog registry, the durable surface projection, and the writes the model-facing tools and the browser Client dispatch through it."
kind: "package-reference"
---

# @deepseek-ai/dsh-a2ui

English | [中文](README.zh.md)

## Summary

`ctx.a2ui` owns the declarative surface capability: the registered component catalogs, the durable Session projection that exposes every retained surface to every Client, and the writes that render, update, close, and dispatch into a surface. The model-facing tools in `@deepseek-ai/dsh-tool-a2ui` and the browser Client both go through it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the service wherever a Session exists. It registers its projection against `ctx.sessionProjections` and stays usable without that registry for catalog reads.

```yaml
- id: a2ui
  name: '@deepseek-ai/dsh-a2ui'
  config:
    maxSurfacesPerSession: 64
    defaultWaitTimeoutSeconds: 120
```

`ctx.a2ui.createSurface`, `updateSurface`, and `deleteSurface` write `a2ui/create`, `a2ui/update`, and `a2ui/delete` Session events. `ctx.a2ui.awaitAction` holds a foreground wait until the user acts, the window closes, or the caller's signal aborts. `ctx.a2ui.dispatchAction` commits the user's data-model edits first, then resolves a wait or steers the action into the running turn.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<a id="understand-the-implementation/source-map"></a>
### Source map

`src/index.ts` holds the Service Definition, the catalog registry, the foreground waits, and the Remote dispatch. `src/projection.ts` holds the pure surface fold and the Session projection. `src/types.ts` holds the client-safe surface, action, and event vocabulary.

<a id="understand-the-implementation/service-roles"></a>
### Service roles

This package is the Service Definition and provider of the surface seam. `@deepseek-ai/dsh-tool-a2ui` is its model-facing Consumer, and the browser Client consumes the same projection over the Remote boundary.

<a id="understand-the-implementation/projection"></a>
### Projection

The projection folds `a2ui/*` events plus the turn and step position and the durable result of the call that created a waiting surface. A position-only change reuses the same surface view, so no Client publication occurs.

-----

<a id="further-exploration"></a>
## Further Exploration

- [tool-a2ui package](../tool-a2ui/README.md) — the model-facing tools over this seam.
- [A2UI protocol library](../../util/a2ui-protocol/README.md) — the compiler, pointer engine, and expression evaluator.
- [Interaction group map](../README.md) — adjacent approval and question surfaces.

-----

<a id="model-experience"></a>
## Model Experience

### Dispatched action message

#### What the model sees

A rendered surface adds nothing to model context by itself. When the user acts and no foreground wait resolves the call, the seam steers a user message whose source is `a2ui-action` and whose text is compact JSON `{"kind":"a2ui_user_action","context":{…}}`; the surface id, action name, and source component travel on the message source.

#### Token effect

One user message per dispatched action, growing with the context the renderer evaluated.

#### KV Cache effect

Append-only: the steered message enters the next request after the surface events it follows, so earlier requests stay prefix-stable.

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **No browser renderer ships here** — this package owns the seam, the projection, and the Remote dispatch; a Client renders the surfaces it projects.
- **Writes need the projection** — a context without `ctx.sessionProjections` still reads catalogs, but a surface write fails as `PROJECTION_UNAVAILABLE` instead of recording a position.

<a id="dev-note"></a>
### Dev Note

Run `pnpm run test packages/interaction/a2ui` after changing the fold or the limits; the package specs drive the real registry, projection, and agent registry.
