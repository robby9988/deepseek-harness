# Product & Strategy Guide

Use when scoping features, prioritizing tradeoffs, or deciding what NOT to build.

## Framing questions

1. Name the specific user job, the current painful workaround, and the moment the product succeeds or fails.
2. Separate core requirements (must hold for the workflow to work) from optional enhancements.
3. State who bears the cost of complexity: end users, maintainers, support, or runtime latency.

## Tradeoff check

- Compare shipping the minimal reversible version first versus committing early to a broad platform abstraction.
- Identify the single riskiest assumption (demand, usability, performance, distribution, or trust) and design the cheapest test for it.
- Define explicit non-goals so scope creep is visible before implementation begins.

## Decision output

- **Target outcome**: observable user change after shipping.
- **Explicit non-goals**: work deliberately deferred or excluded.
- **Success and stop signals**: measurable criteria to expand, adjust, or retire the bet.
