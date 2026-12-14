---
name: review-findings
description: "How an agent decides what to do with review findings it receives, from a review subagent, or bot or human comments on a pull request. Load it when findings arrive, before acting on any of them. Not for doing a review."
---

# Review findings

Check each claim against the code and the requested outcome. Apply the `architecture` skill's corner-case rule yourself, even when reviewers agree. Drop cases it rules out before ranking findings, proposing fixes, filing issues or reporting back. Reject tests AGENTS.md's test rule excludes.

Prefer a simpler design that removes the problem. Take a simplification backed by evidence unless you can say why it would make the design worse. A reviewer's label or the size of a refactor alone is no reason to reject a finding.

When AGENTS.md's "Questions for the owner" makes a finding the owner's call, that rule holds for what this change already built too. Don't hold the merge for the owner's answer on that finding; the change itself still follows the `asking-the-owner` skill's "Reviews by a person".

Fix accepted design or architecture problems in the change when they fit. For larger ones, use the `issue-tracking` skill to file a related issue.

Summarize accepted fixes in one line. Explain material disagreements and notable design choices. Answer human and bot comments on the PR as `landing-a-change` says.
