---
name: ticket-spec
description: "How a ticket starts: whether it needs a spec, and how to write one and get it reviewed against the principles in `.agents/principles.md`. Load it when starting a ticket, to decide whether it needs a spec, and before writing or revising one. Not for building the ticket, reviewing its code or reviewing a spec, which is the `spec-review` skill."
---

# Ticket spec

A ticket gets a reviewed spec before any code, unless it is small: the change is obvious, adds no part, state or setting, and stays out of the critical parts (principle 6 in `.agents/principles.md`), such as a one-line fix or a wording change. A small ticket goes straight to the build. Say in your report why it had no spec.

Before changing user-visible behavior, capture the current result with the verification skill. For CLI output, keep the command and its output. For a visual change, capture each affected state.

## Writing a spec

1. Load the `architecture` skill so the design stays clean, layered, and modular.
2. For a feature, first look for an existing path it is a variant of, such as the same kind of setting for another owner, and design the feature as an extension of the one you find. For a bug, find the root cause as the `architecture` skill says, then spec the change.
3. Choose the design by the principles in `.agents/principles.md`. For principle 2, check the design against open issues for this repository.
4. Write the spec as "What a spec holds" says, as a document linked from the issue. For a direct request without an issue, share it with the requester.
5. Start the spec reviewers together, one subagent per skill: `spec-review` and `long-term-review`, plus `database-review` if the proposal changes the database schema, stored data or how the application reads or writes it, even through existing queries. Brief each as `.agents/handoff.md`'s "A spec review brief" says: the issue, the spec and the requester's words.
6. Handle their findings with the `review-findings` skill. Rewrite the spec as the current design, with no review history or appended changelog, and cut detail that doesn't affect a decision. Recheck Why and the opening of How against "What a spec holds" before asking for approval. Report the spec and its decisions to whatever started you. If AGENTS.md delegates the build decision, proceed. Otherwise get a person's review of it as the `asking-the-owner` skill's "Reviews by a person" says, and build with their changes.

## What a spec holds

Write the spec for a person who hasn't seen the code, and apply the `unslop` skill. Like the pull request in `landing-a-change`, open with Why and How.

- **Why:** describe the request in one or two sentences, following the [requester’s reason](../technical-writing/SKILL.md#the-requesters-reason). Link the issue if there is one. For a bug, name the root cause.
- **How:** summarize the change in two sentences. If a smaller fix is plausible, say whether it suffices and, if not, what remains. Mark any optional work. Follow with short sections a person can read one at a time, leading architectural sections with a diagram and keeping code-level detail last. Draw diagrams as text the reader can render, such as a Mermaid block, so a person can edit them. For a picture such a diagram can't draw, generate an image and upload it to the spec. Add an example where it says more than prose, such as a message or an input before and after.
- **Alternatives considered:** When a decision had a serious alternative or affects an open issue, explain it briefly. What did we choose, and why? What would each credible alternative do better, and why didn’t we choose it here? Name the evidence or constraint that decided it and the open issues checked. Omit minor choices and don’t invent alternatives.

When research informs a decision, link a separate research document from the spec, even if the comparison is short. Include the sources, methods, findings and limits a reviewer needs to check the decision. A longer comparison can go in that document too. Keep the reasons in the spec so a reader can judge the choice without opening the research.
