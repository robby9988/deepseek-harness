---
description: "Web boot kernel for the web GUI: two-stage boot of the client plugin tree, the framework-free boot page, and the shared module table, for users and maintainers composing or debugging the browser application."
kind: "package-library"
---

# @deepseek-ai/dsh-client-web

English | [中文](README.zh.md)

## Summary

`dsh-client-web` boots the web GUI from the Host-provided graph. The UI mounts once every present required plugin and its service dependencies are active; other plugins continue activating in the background. Optional failures appear in the console and plugin diagnostics. A framework-free boot page keeps required-plugin failures visible instead of a blank screen. The package also defines the shared module table (`PLATFORM_MODULES`) that every dynamic bundle resolves its externals against. The model never sees this package.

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

Use it when you assemble the browser application: `apps/web`'s Vite entry runs `new AppWebEntry(container).run()` against the mount point, and the boot page carries the user through activation. Ordinary browser callers pass no options. A pre-injected page transport is the default ahead of the `seams` override: when `globalThis.__DSH_TRANSPORT__` carries `loadBundle`, the module stage adopts it as the bundle transport and retains the immediate-tier prefetch through that carrier; when it carries `resolveAsset`, the module stage adopts it as the resolver that maps each `require.asset` package-asset reference to a URL the page can load; while explicit `seams` still win (for example jsdom tests, where external `<script>` execution cannot reach the page context).

Static application pages install `__DSH_BOOT_READY__` before the entry runs. The boot page renders immediately while `run()` waits; the page owner applies the Host rows with `applyIndexInjections` and resolves the deferred after all scripts finish. A rejected deferred renders a boot failure unless the caller supplies `run(onFailure)` to present the error externally while retaining the loading page. Desktop uses this callback to request native recovery. Desktop and WebWorker share the injection interpreter; server-side `tapIndex` HTML transforms apply only to served documents.

The shell base styles preserve authored text sizes when mobile browsers rotate or unfold. Browser zoom and the appearance font-size setting remain available. They also apply automatic CJK/Latin spacing to ordinary content in supporting browsers. Semantic code and terminal, diff, read, and search output containers retain literal source spacing and column alignment; browsers without `text-autospace` support ignore both declarations.

The shell bundles React, Cordis, Zod, TanStack Virtual, its own boot code, and the static Client library `client-store`, whose ESM keeps its Zustand and Immer imports for the final Web build. `ui-slots`, `ui-primitives`, and `ui-dockkit`, including Markdown, KaTeX, and Shiki in `ui-primitives`, arrive as `immediately` dynamic plugin rows, and their fonts and language chunks are package assets and chunks of those rows.

### What boot looks like

Boot runs in two stages: the module stage adopts the parser-loaded bootstrap batch, builds the module system from the Host-provided boot graph, and prefetches the `immediately` tier through the shared application-batch URL, which executes once. The plugin stage starts every graph entry, prioritizing required packages and their declared dependency closure. It hands the marked boot DOM to the UI renderer when the required entries are active; unrelated entries continue activating and can contribute UI afterward. `run()` resolves after the full initial roster settles, so its return remains suitable for callers that need every initial registration.

### The boot page

The boot page uses plain DOM and local CSS, so bundle and plugin-activation failures remain visible: it shows one spinner node whose CSS arc grows as entries activate. The spinner and its animation phase persist until the application replaces the boot page. Before required readiness, a known required import or activation failure is reported immediately; the initial complete-roster audit also diagnoses missing services. An optional failure produces one console warning and appears in the Plugins page after initial settlement without stopping the application. If that initial audit finds a required entry inactive, the kernel releases the application mount and restores the boot page for failure reporting. The console retains original import errors.

<a id="the-shared-module-table"></a>
### The shared module table

`PLATFORM_MODULES` (in `src/platform.ts`) lists the specifiers every dynamic bundle leaves to the module table by default — the shell-seeded React, Cordis, Zod (`zod`), TanStack Virtual (`@tanstack/react-virtual`), and the static Client library `client/store`, and `ui-slots`, `ui-primitives`, and `ui-dockkit`, whose `immediately` rows answer their names — and together with `PRELOADED_CLIENT_EXTERNALS` (the parser-preloaded runtime row) defines the implicit external baseline every dynamic bundle resolves against. `dsh.client.external` adds only exact non-baseline requests; see [shared modules and the module graph](../AGENTS.md#shared-modules-and-the-module-graph).

Built-in and installed browser plugins in the same page receive the same module instances. The shell supplies the dependency versions declared in this package's `package.json`; the module table does not negotiate versions per plugin. External plugins that use these modules must target a host that provides the required specifiers and APIs, and keep those imports external when building their client bundle. Inlined dependencies remain private to their bundle; Host code and Workers resolve their dependencies separately.

The workspace static library `client-store` delivers `lib/index.js` as ordinary ESM with one more export, `__$dsh_client_module_manifest`. The shell registers that manifest; its factory returns the library's own exports without the manifest, so business imports through the module loader and native imports see the same values. `ui-slots`, `ui-primitives`, and `ui-dockkit` are `immediately` rows of the Web composition whose `lib/client.js` registers the module under its package name, so a bundle that requires the name receives that row's exports; `seed.ts` registers only the shell-seeded modules. `clientShell()` builds this boot package as ordinary ESM so its startup code and loading-page CSS do not depend on the module renderer.

### Configuration

The package accepts no plugin config of its own; the generated [configuration catalog](../../../docs/config-catalog.md) lists every plugin config in the repo for comparison.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Menus use the shared `MenuSurface` material, including the macOS backing for background blur; custom content follows the [menu rules](../../../docs/web-styling.md#component-rules).

On macOS, native window regions use full element boxes without overflow clipping. The shell resets inherited regions and limits automatic control exclusions to `data-window-drag` rows or explicit `data-window-drag-controls` scopes. Scrollable content outside those scopes receives no automatic exclusion. An interactive viewport without nested drag rows uses `data-window-drag-exclude` to exclude only its own box; covering overlays and containers with their own drag rows declare their regions separately. Body portals need a real box, or an explicit exclusion on their visible content.

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the boot kernel is built; observable behavior is covered in [Use this package](#use-this-package).

### Design concept

The kernel owns the module system, the Cordis Loader, and the boot page. The Host owns the graph, batch preload, and loader facade, so `AppWebEntry` never knows the bootstrap package id or parses the wire format. Required-entry readiness determines the renderer handoff; the complete-roster audit remains owned by the same initial entry operation.

### Two-stage boot

`run()` calls the Host-installed `window.__ModuleLoader__.create({ boot, staticModules, ...seams })`; the facade returns the constructed module system and parsed manifest after adopting the parser-loaded bootstrap batch. The module stage prefetches the `immediately` tier. The plugin stage mounts the Loader, assigns `loader.internal = modules`, and starts every graph entry. Required and immediate packages, plus the transitive closure of their package `inject` and `external` metadata, are scheduled first. Metadata prioritizes imports; Cordis service injection remains the activation authority, including providers absent from those metadata edges.

`startClient()` exposes two promises. `ready` resolves when all present names on the required list in [`src/boot-client.ts`](src/boot-client.ts) are active. An absent name has no effect; a custom roster with no listed names retains complete-roster readiness. `settled` waits for every initial import and activation, then applies [Host startup strictness](../../../.agents/notes/implemented/architecture/2026-09-09-consumer-owned-startup-strictness.md): inactive required entries reject with an aggregate report, and optional entries produce one warning. A required entry waiting on an unavailable service remains fatal even when its provider is otherwise optional. Entries without a fiber are reported as import failures. The complete-roster `bootClient()` wrapper retains its original audit-before-return behavior for test carriers.

The initial audit runs inside Client Modules' serialized entry operation, before queued graph updates and hot replacements can change the tree. A scoped renderer mount preserves service-driven remounting during HMR. Repeated `run()` calls share one startup; disposal cancels readiness, prevents late mounting, and waits for owned entry and transport work to settle. Closing before Host injections finish does not wait for that external injection promise.

Browser User Timing entries `dsh:client-required-ready` and `dsh:client-settled` measure elapsed time from `run()` to the two milestones. They measure plugin readiness and settlement, not paint or interaction latency.

### Boot page mechanics

The boot page is plain DOM with local CSS whose fallback fonts and colors match the theme tokens that arrive during loading. `internal/status` events drive one spinner node until required readiness. Entry failures reach the page only through the required-entry policy. Hydration preserves the node and animation phase through the application commit, and `fail()` renders the thrown reason. React mounting, slot rendering, and assembly live in `ui-renderer`; `ui-layout` owns the assembled browser-title projection.

The boot kernel delegates manifest entry creation to Client Modules so live graph synchronization owns the same entry identities after startup. Initial and later page-local failures appear in the synchronization notice at the top of the Plugins page; only required initial failures reject startup.

The boot DOM retains `data-dsh-boot` until application content replaces it; a startup failure is an alert inside that DOM. The Web entry curtain observes these states, keeping its slow-start scene visible during plugin loading and revealing a failure report immediately. The curtain is decorative and hidden from assistive technology; the boot page retains its accessible content. Its only text is elapsed time, formatted with the browser's default number locale and the SI symbol `s`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Library entry: `AppWebEntry`, `getStaticModules`, platform tables |
| [`src/boot.ts`](src/boot.ts) | `AppWebEntry`: module stage, boot page, immediate-tier prefetch, scoped renderer handoff, timing and teardown |
| [`src/boot-client.ts`](src/boot-client.ts) | `startClient` / `bootClient` / `assertEntriesActive`: Loader ownership, required readiness, full activation audit |
| [`src/mount.ts`](src/mount.ts) | `mountClient`: renderer handoff through a `uiRenderer` dependency fiber |
| [`src/boot-page.ts`](src/boot-page.ts) | Framework-free boot page: spinner, per-entry status, failure rendering |
| [`src/platform.ts`](src/platform.ts) | `PLATFORM_MODULES` / `PRELOADED_CLIENT_EXTERNALS`: the implicit external baseline |
| [`src/seed.ts`](src/seed.ts) | Static module table handed to the loader at boot: the shell-seeded `PLATFORM_MODULES` entries |
| [`src/window-drag/regions.ts`](src/window-drag/regions.ts) | The darwin app-region composition model, and the interactive selector `base.css` subtracts |
| [`src/base.css`](src/base.css) | Page defaults and native drag regions; inert subtrees neither add nor subtract drag rectangles |
| [`src/window-drag/recall.ts`](src/window-drag/recall.ts) | The shell's one window drag-rect watcher (electron/electron#32341): measure the marked rows per frame and pulse the recall mark while they move |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these when the boot contract is not enough: the module system it boots, the renderer that mounts the app, and the client authoring rules behind the baseline.

- [Client module system](../modules/README.md) — the lazy module table and boot graph this kernel consumes.
- [UI renderer](../ui-renderer/README.md) — receives the mount point and binds slot data to React.
- [Client modules subsystem](../../../docs/subsystems/client-modules.md) — the web plugin table, boot graph wire, and bundle route.
- [Client authoring rules](../AGENTS.md#shared-modules-and-the-module-graph) — the shared-module baseline and `dsh.client.external` semantics.
- [Client group map](../README.md) — the browser half this package belongs to.

-----

<a id="model-experience"></a>
## Model Experience

None, as the boot kernel is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define what the boot kernel does not support. They are current package constraints, not a task backlog.

- **Background activation still requests the complete roster** — every initial plugin is imported, and shared application batches may carry both required and optional packages. Earlier required readiness does not provide per-entry on-demand loading or reduce downloaded bytes; optional areas can appear after the first application mount.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
