---
name: no-comments
description: "Strip code comments down to what AGENTS.md's comment rule keeps: get an independent review, fix accepted findings and offer to enforce constraints. Use when asked to remove comments from a diff or files, and for landing-a-change's comment pass."
license: MIT
metadata:
  upstream-source: "https://github.com/cursor/plugins"
  upstream-path: "pstack/skills/no-comments/"
  upstream-revision: "2f87c854fe3e2fcda44ca86b46ede35aad3c46b7"
  upstream-relationship: "adapted"
  upstream-license: "MIT"
  upstream-license-file: "LICENSE"
  upstream-baseline-kind: "recorded"
  upstream-sicko-source: "https://github.com/cursor/plugins"
  upstream-sicko-path: "pstack/agents/comment-sicko.md"
  upstream-sicko-revision: "2f87c854fe3e2fcda44ca86b46ede35aad3c46b7"
  upstream-sicko-relationship: "adapted"
  upstream-sicko-license: "MIT"
  upstream-sicko-license-file: "LICENSE"
  upstream-sicko-baseline-kind: "recorded"
  upstream-why-source: "https://github.com/cursor/plugins"
  upstream-why-path: "pstack/skills/why/"
  upstream-why-revision: "2f87c854fe3e2fcda44ca86b46ede35aad3c46b7"
  upstream-why-relationship: "adapted"
  upstream-why-license: "MIT"
  upstream-why-license-file: "LICENSE"
  upstream-why-baseline-kind: "recorded"
  upstream-architect-source: "https://github.com/cursor/plugins"
  upstream-architect-path: "pstack/skills/architect/"
  upstream-architect-revision: "2f87c854fe3e2fcda44ca86b46ede35aad3c46b7"
  upstream-architect-relationship: "adapted"
  upstream-architect-license: "MIT"
  upstream-architect-license-file: "LICENSE"
  upstream-architect-baseline-kind: "recorded"
  upstream-clanker-stuff-source: "https://github.com/gjermundgaraba/clanker-stuff"
  upstream-clanker-stuff-path: "skills/no-comments/"
  upstream-clanker-stuff-revision: "b121a5d825981417c3e5f9a7a9ddbfe6e67ef635"
  upstream-clanker-stuff-relationship: "adapted"
  upstream-clanker-stuff-license: "MIT"
  upstream-clanker-stuff-baseline-kind: "recorded"
---

# No comments

Use the caller's files or diff, otherwise the branch's committed diff against its base, normally `main`. Include every comment on a declaration or block the diff adds, moves or changes, even when the comment predates the diff.

## Independent review

Give a fresh, read-only reviewer the exact scope, base, paths and [review brief](references/comment-sicko.md). Include any in-scope uncommitted changes in the material it can read. Keep unrelated edits intact. The reviewer needs no conversation history.

If you can't get an independent review, say which check is missing and why. Continue the other checks and leave the independent pass open.

## Act on the findings

1. Check each finding and any missed suppressions against AGENTS.md's comment rule. Reject out-of-scope findings and keep comments with a verified exception. Trace disputed claims through the code and [its history](references/rationale.md).
2. Set aside constraint comments for step 3. Remove other comments that lack an exception. When a comment explains a surprise in our code, fix the cause as the `architecture` skill says. Stay within scope and report any work that falls outside it.
3. For a constraint our code could enforce, offer the cheapest in-scope type, runtime check, test or lint rule. Get approval before encoding it. An unattended run needs the caller's pre-approval. If approved, encode it before deleting the comment. Otherwise remove the unsupported comment and report the open constraint.
4. Check the resulting diff against the starting files. Summarize removals, disputed findings and their evidence, code fixes and any open decisions or missing checks. Omit empty categories.
