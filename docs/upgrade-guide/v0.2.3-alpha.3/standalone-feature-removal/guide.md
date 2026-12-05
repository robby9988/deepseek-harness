---
kind: upgrade-guide
description: The standalone distribution removes computer operation, Stagehand, the ACP server, Python packages, automatic updates, recommendations, optional presentation features, and telemetry.
---
# Standalone feature removal

English | [中文](guide.zh.md)

## Change

The standalone distribution removes computer operation and its native/MCP providers, the Stagehand browser provider, the outward ACP server and `acp` profile, and the Python SDK and wheel release pipeline. Playwright and Chrome DevTools browser providers, the external ACP subagent adapter, and the TypeScript SDK remain available.

Automatic and mandatory desktop updates, channel selection, and the upstream publishing pipeline are removed. Desktop installations are updated manually. The fork's Windows x64 unsigned release workflow remains available.

Post-answer creation/plugin recommendations and action cards, skill badges, reasoning translation, the optional all-prompts session-title bundle, and the user-facing session inspector are removed. Default first-prompt titles remain.

Session-log and installed-plugin uploads, OpenTelemetry exporters, product analytics, anonymous identifiers, and automatic account/device prefilling of the contact form are removed. Feedback stays in local session records. Model requests still transmit the messages and attachments needed for inference. Office and its bundled Python runtime remain.

## Migration

1. Install the new Windows desktop installer manually. Future releases require the same manual installation step.
2. Remove dependencies on deleted packages from custom plugins. Replace Stagehand with the retained Playwright or Chrome DevTools provider. Replace an outward `dsh acp` integration with the retained TypeScript SDK or CLI; the external ACP subagent adapter is unaffected.
3. Replace Python SDK consumers with the TypeScript SDK or CLI. There is no replacement Python wheel in this distribution.
4. Previously shipped optional bundles and their known configuration rows are filtered during startup. Your existing profile patch files are preserved. Remove obsolete rows from custom configuration when convenient; unrelated configuration errors continue to surface normally.
5. Open an existing session and start a new one. Released action-card, computer-use, and upload-receipt data remain readable as historical data; no removed feature executes during restoration. Existing session files are not deleted.
