# Decision Memo Guide

Use when writing proposals, RFCs, or concise summaries for reviewers who must approve or reject a choice.

## Structure

1. **Decision requested** (1-2 sentences): what needs approval, deadline, and default if deferred.
2. **Context & constraints**: only facts and hard limits that actively constrain the options.
3. **Options compared**: at least two realistic options plus doing nothing, with concrete pros, cons, and reversible vs irreversible impact.
4. **Recommendation & risks**: preferred option, why it beats the runner-up, and the main failure mode with mitigation.
5. **Verification plan**: how the team will confirm success or detect rollback triggers after shipping.

## Editing checks

- Put the conclusion first; bury neither risks nor open questions at the bottom.
- Replace vague adjectives ("cleaner", "scalable", "better") with observable consequences.
- Separate confirmed facts, estimates, and value preferences so readers know what is debatable.
