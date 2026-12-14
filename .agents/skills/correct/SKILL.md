---
name: correct
description: "Use when the same mistake recurs. Check the evidence, prevent the repeated mistake and prove the check catches a real past example."
license: MIT
metadata:
  upstream-source: "https://github.com/cursor/plugins"
  upstream-path: "pstack/skills/correct/"
  upstream-revision: "2dd5c0ccc5b207dc23a69759871a35954082cbf7"
  upstream-relationship: "adapted"
  upstream-license: "MIT"
  upstream-license-file: "LICENSE"
  upstream-baseline-kind: "recorded"
---

# Correct

Check a correction against the code and the requested outcome. Fix a verified mistake now. If the evidence still supports the original choice, explain why. An explicit standing decision follows AGENTS.md's Standing rules.

Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles. Design the repo so a change that looks right from one file is right for the whole repo.

## Find the mistake classes

Look for the same mistake in commits, reverts, review comments and workarounds. Group mistakes by cause. Require two distinct occurrences before adding a general rule. Several comments on one mistake count once.

## Fix each class at the highest level that works

1. **Eliminate it with architecture.** Give each piece of state one owner and each task one supported way. Hide internals so the wrong import fails. Replace hand-synced lists with one source of truth. Delete old ways and dead code an agent would copy.
2. **Enforce it with types so the bad state can't be written.** If bad code still compiles, add a lint or CI check whose error names the file, type, or function to use instead. If the pattern is already common, fail only when a change adds more.
3. **Test the behavior.** Fix or delete any test that still passes when the behavior it checks breaks, or that fails when only the internals change.
4. **Write docs or agent rules last, only for judgment calls.** Nothing fails when an agent skips them.

## Fix and prove

Then fix the most frequent classes now, one commit each. Prove each new check fails on a real past mistake. Run the same command locally and in CI.

## Keep the rule table

For each recurring mistake that can still happen, pair its rule with what enforces it in `AGENTS.md` under Enforced rules. If a rule already exists, address the gap in its enforcement. Drop the row once the mistake can't happen.

**Reply:** one bullet per class naming the mistake, its evidence, and the enforcement added: commit, type, lint or test. Note why a higher level didn't work only when it isn't obvious.
