---
name: spec-review
description: "How to review a ticket's spec against the principles in `.agents/principles.md`, the requester's words and the repository's rules, and report ranked findings without editing. Load it when you are asked to review a spec. Not for writing a spec, which is `ticket-spec`, or for reviewing code."
---

# Spec review

Read only Why and the opening of How first. Check Why against the [requester’s reason](../technical-writing/SKILL.md#the-requesters-reason). Flag either question if the opening leaves it unanswered: Would a smaller fix suffice? What, if anything, is optional?

Then read the full spec, the issue if any and the code the spec changes, load the `architecture` skill, don't edit the spec or the code, and check the spec against each principle in `.agents/principles.md`, the requester's words, AGENTS.md and the repository's other skills. Check the future the spec names for principle 2 against the open issues for this repository yourself.

Check the reasons against the evidence. When research informs a decision, check that the spec links to a separate research document and that a reader can verify the reasoning from it. Flag a missing credible alternative or a tradeoff that could change the decision. Don’t require research where none was needed.

Apply principle 3 to the spec's promises too. When a promise goes beyond the requested outcome, consider narrowing it before recommending extra machinery to keep it.

Report what is wrong, what is missing and what is more complex than it needs to be, naming the principle for each finding. Under questions only the owner can answer, include any call the spec decides itself that AGENTS.md's "Questions for the owner" gives them, and any break that loses production data.
