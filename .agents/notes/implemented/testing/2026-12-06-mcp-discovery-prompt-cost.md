# Agent Note: MCP discovery prompt-cost measurement

Status: implemented

English | [中文](2026-12-06-mcp-discovery-prompt-cost.zh.md)

## Problem

Loading MCP tools on demand removes their full schemas from the initial request, but a prompt catalog still repeats every name and summary. A bounded search mode needs evidence that the assembled request stays small and that selecting a tool adds its definition for the next step. Counting source strings or mock registry entries does not measure the prompt that the model receives. The repository has a heuristic token meter, but no exact provider tokenizer for this workload.

## Decision

The [MCP discovery benchmark](../../../../benchmarks/mcp-tool-discovery/README.md) drives real AgentLoop requests for `eager`, `on-demand`, and `search` in separate plain-Node processes. The 50 report tools share reviewed, ordinary nested input schemas with filters, field selection, sorting, and pagination. Their definitions come from the public MCP bridge. A private benchmark adapter bundles the existing loader because it has no public Node export; production packages remain external and resolve to built JavaScript. No production export exists solely for measurement.

The model adapter records system text and tool schemas from `GenerateOptions`, then follows a fixed search/load/call sequence. It emits no usage claims. The selected tool callback runs once through the production tool pipeline, and the next request confirms that the workflow completed. Eager mode takes two model requests, on-demand takes three, and search takes four for this synthetic sequence.

### Measurement and budget

The primary quantity is UTF-8 bytes of `JSON.stringify({system, tools})`, including framing and escaping. Separate system and schema byte counts explain the total. The production token-meter estimates are labeled estimates and do not determine the verdict. Initial search metadata must be at most one quarter of initial eager metadata for the fixed 50-tool workload. This expresses the project's 75% context-size goal as a reproducible byte budget without claiming a tokenizer-specific result. The search/on-demand ratio is reported without an additional acceptance threshold.

The focused plain-Node run on Node 24.22.3 reports these values. Search uses 1.40% of eager initial metadata and 13.74% of on-demand initial metadata, reductions of 98.60% and 86.26%. The selected request measures metadata only; its prior discovery and load results are excluded.

| Mode | Initial system bytes | Initial tool schema bytes | Initial payload bytes | Initial estimated tokens | Selected payload bytes | Selected estimated tokens |
|---|---:|---:|---:|---:|---:|---:|
| `eager` | 48 | 91,651 | 91,721 | 22,933 | 91,721 | 22,933 |
| `on-demand` | 8,889 | 358 | 9,324 | 2,321 | 11,157 | 2,779 |
| `search` | 307 | 946 | 1,281 | 322 | 3,114 | 780 |

This case has no timed endpoint, retained-memory endpoint, or reference-machine time calibration. Its worker deadline detects a hung workflow only. The byte ratio is dimensionless, so machine time scales and variance headroom do not apply. Each mode owns a fresh process and context; there are no files, ambient repositories, credentials, network services, or recorded Sessions in the workload. The required benchmark lane discovers the case through its normal file glob.

## Alternatives considered

**Manually concatenate tool schemas and guidance.** Rejected because it can omit the actual registry projection, guidance admission, or request preparation and still report a favorable ratio. The measured fields come from real model requests.

**Report heuristic estimates as exact token savings.** Rejected because provider serialization and tokenization affect actual usage. The existing token meter supplies explicitly labeled estimates beside exact serialized byte counts; it does not generate fake usage events.

**Use live MCP servers or model calls.** Rejected because network services, credentials, remote schema changes, and model decisions would make the fixture nondeterministic. The benchmark measures the local discovery path with fixed schemas; integration tests and recorded-session replay own transport and transcript semantics.

## Consequences

The measurement covers initial discovery metadata and the selected tool's later definition. It excludes discovery/load result history, unrelated profile prompts, server instructions, resource tools, provider serialization, transport startup, latency, billing, and task completion rate. Search adds explicit discovery and loading steps in the measured sequence; fewer initial bytes do not establish lower total task cost. A one-tool selection does not establish behavior for a task that eventually loads all 50 tools.

This decision supplements the [backend continuation benchmark](2026-09-06-backend-continuation-performance.md), whose timing and memory measurements address different user paths. No earlier active decision is superseded. Package tests retain ownership of query matching, page bounds, cursor invalidation, permissions, reconnect, disposal, and concurrent Agent isolation.
