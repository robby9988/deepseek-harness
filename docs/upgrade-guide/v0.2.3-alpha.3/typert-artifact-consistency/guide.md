---
kind: upgrade-guide
description: "Custom Typert writers now require writable build state and reject concurrent writes."
---

# Typert artifact writers coordinate workspace output

English | [中文](guide.zh.md)

## Change

Custom builds using `@deepseek-ai/dsh-typert-generator` previously wrote package outputs without a workspace completion record or writer exclusion. `writeWorkspaceArtifacts()` and `writePackageArtifacts()` now require writable `.dsh-build` state and reject an active or abandoned writer lock. A package-only write inside a workspace invalidates its completed generation.

## Migration

1. Allow the writers to create and modify `.dsh-build/` at the workspace root. A standalone package uses its own root for this state.
2. Serialize writers sharing that root, and finish generation before starting artifact consumers. Do not publish another generation while consumers are reading the previous one.
3. After `writePackageArtifacts()` writes inside a workspace, run a complete workspace generation and pass its full artifact set to `writeWorkspaceArtifacts(root, artifacts)` before consuming it. Package-only output does not certify a complete workspace.
4. If an interrupted process leaves `.dsh-build/typert-artifacts.lock`, confirm every writer has stopped before removing that lock. Regenerate all workspace artifacts after cleanup.
5. Call `const generation = assertWorkspaceArtifacts(root)` before each consumer and `assertWorkspaceArtifacts(root, generation)` afterward. Both calls must succeed; a failed check invalidates that consumer's result. Regenerate when needed and rerun the consumer.

The checks verify completed output consistency; they do not determine whether current source declarations need regeneration. The [generator README](../../../../packages/typert/generator/README.md#artifact-consistency-and-failures) owns completion-record details and failure recovery.
