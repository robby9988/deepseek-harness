---
name: pathfinder
description: Layered reasoning guides for architecture, debugging, security, research, product, experiments, memos, and alignment. Load only the matching guide on demand.
disable-model-invocation: true
---

# Pathfinder

Use this pack as a router, not a checklist dump. Pick the single guide that matches the current decision, read that relative file from `<skill_resources>`, apply only the checks that could change the outcome, and ignore the rest.

| Problem type | Guide | Read when |
|---|---|---|
| Architecture & system design | `guides/engineering-architecture.md` | Choosing modules, ownership, APIs, storage, or migration paths |
| Debugging & root cause | `guides/debugging-root-cause.md` | Investigating flaky behavior, regressions, crashes, or unexpected output |
| Security & threat modeling | `guides/security-threat-model.md` | Reviewing trust boundaries, auth, injection, supply chain, or privilege |
| Research & causality | `guides/research-causality.md` | Separating correlation from cause, checking hidden confounders or bias |
| Product & strategy | `guides/product-strategy.md` | Scoping features, choosing tradeoffs, pricing, or sequencing roadmaps |
| Data & experimentation | `guides/data-experimentation.md` | Designing A/B tests, benchmarks, metrics, or sample thresholds |
| Decision memos | `guides/decision-memo.md` | Writing concise proposals, RFCs, or executive tradeoffs |
| Negotiation & alignment | `guides/negotiation-alignment.md` | Resolving stakeholder conflicts, scope disputes, or handoff expectations |

Start by stating the concrete question, the binding constraint, and what evidence would falsify the current hypothesis. Only open a second guide when the decision crosses two distinct failure modes.
