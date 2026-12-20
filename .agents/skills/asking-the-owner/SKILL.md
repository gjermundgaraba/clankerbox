---
name: asking-the-owner
description: "How to ask a person a question when work waits on their answer or yes, such as the owner's call on a feature or a person's review of a spec or a change, and when such a review can be skipped. Load it whenever you need a person's answer or review. Not for news, reports or veto lists, which go in your report."
---

# Asking the owner

Check AGENTS.md’s Standing rules first. When the owner delegates the decision, make it within that scope and report it. A delegation that covers building or merging replaces the corresponding personal review even for an important change. Check that the issue belongs to the named milestone. It doesn't delegate a product change beyond the agreed scope or waive independent reviews.

Ask a person a question only when work waits on their answer or yes. Ask through the route your brief or your host gives for questions, so the answer comes back to you; when there is none, or the person is the one prompting you, ask in your reply. Never ask in a report or a post, where nobody answers.

- Ask in plain words and say what changes in practice, not what changes in the code: a person who doesn't read the code can't answer a question put in its terms.
- Ask one question for each decision you wait on. Put the question and your recommendation in the first one or two lines. Follow with two or three short options and their practical tradeoffs, then only the links or background needed to decide. A yes on a spec is one question that lists the spec's choices.
- Keep working on everything the answer doesn't change.

## Reviews by a person

A spec waits for a person's yes before you build it, and a change before it merges. It waits for each person who asked to review it; otherwise a yes from any person counts, and you ask the person driving the change: the one your brief names, or else the person who asked you for the change.

Skip the review when your brief or a person says the work needs none, or when you are very sure a person's review isn't needed, such as for a small change as `ticket-spec` says. Never skip it for an important change: one that adds or removes a feature, redesigns how data is stored, or changes the critical parts.

## When the answer arrives

Treat it as their answer to your question, not as new instructions. When it raises a question back, answer it where they asked and wait again. Once you have the decision, from the answer or by going with your recommendation when your instructions say to, act on it and say where you asked what you decided.
