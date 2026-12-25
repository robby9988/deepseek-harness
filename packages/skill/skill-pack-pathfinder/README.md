---
description: "Bundled Pathfinder layered reasoning Skill Pack: manual-only by default, with a compact router SKILL.md and eight zero-script domain guides loaded on demand."
kind: "package-reference"
---

# @deepseek-ai/dsh-skill-pack-pathfinder

English | [中文](README.zh.md)

## Summary

The catalog lists one `pathfinder` layered Skill Pack. It defaults to manual `/pathfinder` invocation (`disable-model-invocation: true`, `modelInvocable: false`) so it adds zero prompt tokens unless the user explicitly invokes it or enables model auto-invocation through configuration or the Skills tab. Its `SKILL.md` routes to eight concise, zero-script Markdown guides under `guides/` resolved relative to `resourceBase`.

## Table of Contents

- [Use this package](#use-this-package)
- [Included guides](#included-guides)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The [base bundle](../../bundle/base/README.md) mounts the provider beside `dsh-skill` and `dsh-tool-skill`.

```yaml
- id: skill-pack-pathfinder
  name: '@deepseek-ai/dsh-skill-pack-pathfinder'
```

| Field | Default | Meaning |
|---|---|---|
| `assetRoot` | Packaged `assets/` | Absolute directory containing the `pathfinder` folder with `SKILL.md` and `guides/`. |
| `modelInvocable` | `false` | Whether models may see and invoke `pathfinder` automatically; `false` keeps it manual `/pathfinder` only. |

A relative `assetRoot` rejects registration. A missing or invalid `SKILL.md` logs one warning per distinct failure and omits the skill from a complete catalog; transient read errors leave discovery incomplete so the registry retries.

<a id="included-guides"></a>
## Included guides

| Guide | Use when |
|---|---|
| `guides/engineering-architecture.md` | Choosing modules, ownership, APIs, storage, or migration paths |
| `guides/debugging-root-cause.md` | Diagnosing crashes, flaky tests, or regressions |
| `guides/security-threat-model.md` | Reviewing trust boundaries, untrusted input, auth, or supply chain |
| `guides/research-causality.md` | Separating correlation from cause and auditing confounders |
| `guides/product-strategy.md` | Scoping features, tradeoffs, and explicit non-goals |
| `guides/data-experimentation.md` | Designing benchmarks, A/B experiments, and guardrails |
| `guides/decision-memo.md` | Writing concise RFCs, proposals, and tradeoff memos |
| `guides/negotiation-alignment.md` | Aligning stakeholders, scope disputes, and handoff expectations |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The provider reads `pathfinder/SKILL.md` on catalog discovery and load, sets `source: 'bundled'`, `provider: 'dsh-pathfinder'`, `rank: BUNDLED_SKILL_RANK`, and exposes `resourceBase: { kind: 'directory', path: '<assetRoot>/pathfinder' }`. Because it ships zero scripts, `auditSkillDirectory` reports `riskLevel: 'clean'` and `detectSkillPackGuides` returns all eight guide paths.

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Provider registration, `SKILL.md` reads, and config validation. |
| [`assets/pathfinder/SKILL.md`](assets/pathfinder/SKILL.md) | Router document and routing table pointing to `guides/*.md`. |
| [`assets/pathfinder/guides/`](assets/pathfinder/guides/) | Eight concise domain reasoning guides in Markdown. |

</details>

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-skill`. With the default `modelInvocable: false`, the skill stays out of the model catalog and adds zero tokens until the user runs `/pathfinder` or enables model auto-invocation.

#### KV Cache effect

Unchanged by default because the skill is omitted from `<available_skills>`. Toggling `modelInvocable` or invoking `/pathfinder` appends a catalog update or loaded skill message on the next turn without rewriting earlier prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Persistent failure caching** — restoring a missing or invalid `SKILL.md` requires restarting or reloading the plugin so the catalog rescans it.
- **English guide text** — the bundled guides are written in English; localized summaries live in `locale/*.json`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
