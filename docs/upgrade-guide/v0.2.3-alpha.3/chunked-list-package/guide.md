---
kind: upgrade-guide
description: Direct consumers of dsh-chunked-list must replace the retired package dependency with a collection they maintain.
---
# The standalone chunked-list package is retired

English | [中文](guide.zh.md)

## Change

New releases no longer publish `@deepseek-ai/dsh-chunked-list`. Its only product consumer, the [subagent catalog](../../../../packages/subagent/subagent/README.md), owns the helper internally. The subagent implementation retains the same immutable 64-entry chunks and checkpoint representation; existing Sessions and projection checkpoints need no migration.

External packages importing `ChunkedList`, `appendChunkedList`, `iterateChunkedList`, or `chunkedListSchema` from the standalone package are affected. There is no replacement public collection export in `dsh-subagent`.

## Migration

1. Replace `@deepseek-ai/dsh-chunked-list` imports in your custom package and remove its dependency from `package.json`. If you independently need the collection, move that responsibility behind your own package's API. Do not import `dsh-subagent`'s private chunked-list source.
2. Preserve any checkpoint representation your own package already stores. Verify immutable appends, insertion-order iteration, and checkpoint validation against your existing data and tests.
3. Reinstall dependencies and type-check your custom package to confirm no imports of the retired package remain. Users who only consume the subagent service need no configuration or data changes.
