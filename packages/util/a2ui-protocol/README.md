---
description: "The stateless A2UI protocol library: branded ids, the RFC 6901 pointer engine, the pure expression evaluator, and the surface compiler with its patch reducer."
kind: "package-library"
---

# dsh-util-a2ui-protocol

English | [中文](README.zh.md)

## Summary

The shared A2UI vocabulary: branded ids, the built-in function and component catalogs, the RFC 6901 JSON Pointer engine, the pure expression evaluator, and the surface compiler that accepts either a nested tree or a flat adjacency list and reduces an update into the next revision. Every export is a stateless function, a constant, or a type, so a duplicated installation stays interchangeable.

## Table of Contents

- [Compile a surface](#compile-a-surface)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="compile-a-surface"></a>
## Compile a surface

`compileA2UISurface(input, options)` validates one authored surface against the registered catalogs and the configured limits, and returns either the compiled surface or one issue per rejected property. `applyA2UISurfaceUpdate(surface, update, options)` reduces a partial change — a replacement tree or flat list, data-model pointer patches, a replacement data model — into the next revision with the same validation. Both are pure: callers own the durable log, the projection, and the wire.

`applyA2UIDataPatches` is the pointer reducer both paths share: it writes or removes one value per patch, rejects a pointer that leaves the document or crosses a scalar, and leaves the input untouched when any patch fails. `evaluateA2UIExpression` resolves a dynamic value against a data model with a bounded call depth and only the built-in pure functions.

Every pointer a component declares is validated as an absolute RFC 6901 pointer, except on a component nested inside a `List`: there `./field` and `.` address the item that component renders, and a segment naming `__proto__`, `constructor`, or `prototype` is rejected in both forms.

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Catalogs are compile-time only** — the compiler checks component types against the catalogs it is given; it never fetches a catalog, so a consumer that registers one late must recompile.
- **Pointers address plain JSON** — a patch cannot address an array hole or a non-JSON value; the reducer rejects the whole batch instead of applying part of it.


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
