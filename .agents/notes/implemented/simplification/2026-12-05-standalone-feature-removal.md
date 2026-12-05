# Agent Note: Standalone feature removal

Status: implemented

English | [中文](2026-12-05-standalone-feature-removal.zh.md)

## Problem

The standalone fork carried optional execution backends, presentation plugins, release infrastructure, and reporting paths beyond the product scope selected by its owner. Disabling these rows left package dependencies, installer payloads, IPC endpoints, and configuration surfaces in the distribution. Session history and existing profile files also outlive the plugins that produced them.

## Decision

Remove computer operation, Stagehand, the outward ACP server, Python SDK/wheel publication, desktop update delivery and its upstream publisher, recommendations/action cards, badges, reasoning translation, optional all-prompts titles, and the user-facing session inspector from source and assembly.

Remove session-log and package-inventory upload contributors, product analytics, OpenTelemetry services, anonymous identity generation, and request correlation headers. Local feedback remains a session event. Contact links carry no automatically sampled account or device context. The patched pi-ai surface no longer accepts a telemetry context or installs its unused telemetry dependency.

Keep Playwright/DevTools browser operation, Office including shared textures and its Python runtime, local subagents, the external ACP subagent adapter, TypeScript SDK, authentication, permissions, cancellation, and local persistence. The fork's Windows installer uses manual updates and its existing unsigned GitHub release workflow.

Retired bundles and known feature rows are filtered during profile composition. Ordinary missing plugins still report their existing errors, and profile patch files are not rewritten. Released non-ignorable events and message sources remain pure historical data declarations in the Session package; they do not install an executor, UI renderer, uploader, or Remote service. No session-format version changes.

## Alternatives considered

**Disable the plugins.** This would preserve the dependencies, public configuration, and executable entry points that the owner explicitly requested to delete.

**Delete the historical event declarations.** Released non-ignorable records would become invalid, preventing old conversations from opening. Reading legacy data is part of the retained persistence contract.

**Remove every Python or ACP component.** Office uses a Python runtime independently of the deleted SDK, and the retained external ACP adapter calls another agent. Deleting either would exceed the selected scope.

## Consequences

The removed tools and public SDK/server surfaces are unavailable. Reintroducing them requires an explicit product decision and a reviewed implementation, rather than changing a disabled flag. Users install new desktop versions manually and migrate Python/ACP server integrations to retained interfaces.

Verification covers actual Loader startup from old profiles, legacy session restoration, retained browser and Office assembly, and model requests without auxiliary uploads or identifiers. The [upgrade guide](../../../../docs/upgrade-guide/v0.2.3-alpha.3/standalone-feature-removal/guide.md) records user migration steps.
