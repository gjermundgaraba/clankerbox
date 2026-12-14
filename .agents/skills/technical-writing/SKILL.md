---
name: technical-writing
description: "Use when writing or reviewing documentation, RFCs, readmes, PR descriptions or commit messages. Covers structure, accuracy and what the reader needs to know."
license: MIT
metadata:
  upstream-source: "https://github.com/cursor/plugins"
  upstream-path: "pstack/skills/technical-writing/"
  upstream-revision: "2dd5c0ccc5b207dc23a69759871a35954082cbf7"
  upstream-relationship: "adapted"
  upstream-license: "MIT"
  upstream-license-file: "LICENSE"
  upstream-baseline-kind: "recorded"
---

# Technical writing

Start with what the reader needs to decide, do or understand. Keep the reasons and constraints they need. Leave out internal deliberations and background that only helped you write.

## The requester's reason

Use the reason the requester gave. If they gave none, describe the change without inventing a motivation, an affected user or a cost. A possible benefit isn't evidence of why someone asked.

## Choose the structure

- A tutorial takes the reader through a working example. Show what they should see at each step.
- A how-to gives the shortest reliable path to a goal. Put prerequisites and warnings before the steps they affect. Say how to check the result.
- A reference follows the thing the reader looks up. Use the exact names they will see.
- An explanation answers one question. Say why the decision matters and which alternatives the constraints ruled out.

For a PR description, follow [The pull request](../landing-a-change/SKILL.md#the-pull-request). In a commit message, explain why the change was needed when the diff alone can't.

## Check the draft

Verify paths, commands, flags and UI labels against the revision you describe. For a file count or directory tree, include the command that reproduces it. Link to the source for details that change with the code.

Use `unslop` for the final edit.
