# Research & Causality Guide

Use when interpreting papers, evaluations, ablation results, or competing explanations.

## Evidence audit

1. Restate the exact claim and the population, baseline, and measurement window it applies to.
2. Check how key data was selected, filtered, truncated, or imputed; survivorship and selection bias often dwarf effect size.
3. Ask whether an unmeasured confounder, data leakage, or metric mismatch could generate the same headline improvement.

## Discriminating explanations

- For each rival hypothesis, write one prediction where the hypotheses disagree.
- Look directly at primary artifacts (raw logs, formulas, per-slice metrics) rather than aggregates alone.
- Flag claims that rely on secondary summaries or cite the same underlying source twice as independent confirmation.

## Output discipline

- Separate what the evidence supports, what it rules out, and what remains indistinguishable.
- Preserve qualifiers ("may", "under condition X", "observed on sample Y") instead of flattening them into absolutes.
