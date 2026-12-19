---
name: landing-a-change
description: "The order a change follows from finished code to a merged pull request: a no-comments pass, verify, push, the review subagents, the PR, a person's review, the bot review loop and merging once it is fully ready. Load it once a change is built, when told to ship, and for \"Ready to merge\" when a PR you own gets new comments."
---

# Landing a change

Load the `review-findings` skill with this one.

## The order

Run the checks that apply to the change. If a check fails or cannot run, give the command and error. A check you didn't try is unfinished work.

A change with no issue, such as one asked for directly, skips each step about its issue, here and in the report `.agents/handoff.md` describes, and takes the requester's outcome wherever a step names the issue's "Done when".

1. Commit the change and run the `no-comments` skill on the branch. This step pre-approves encoding each constraint comment as the cheapest in-scope type, runtime check, test or lint rule. Commit what you accept.
2. Run `vp run ready`. For a change to the CLI, SDK, server or host, use `verify-clankerbox`: run its Doctor check first, then exercise the changed behavior. Run `verify-machine-answers` for changes its scope covers. For skills or documentation, check the instructions and links against the checkout.
3. Push the branch.
4. Start a subagent to review the pushed branch. Its prompt is the text below, word for word, with SCOPE/DIFF replaced by the repository and the branch and OUTCOME by the issue's "Done when", or the requester's outcome when there is no issue, followed by PROOF, each check from step 2 with its result, and then only the requester's words, quoted:

   > Use the deslop and architecture skills to review SCOPE/DIFF for correctness and worthwhile simplifications in code and architecture. The change exists to reach this outcome: OUTCOME. Judge the branch against that outcome, not against its own mechanism, and question every part of it: could it reach the outcome with fewer pieces? Identify concrete opportunities to improve maintainability, reduce hand-rolled solutions, cut special handling for unlikely corner cases, and remove product or code constraints that are unnecessarily restrictive (including agent behavior better left to prompts or skills). Do not assume all requirements and special cases need to be maintained, especially if removing them opens up opportunities. Then check the proof below: a product change needs an end-to-end run of `verify-clankerbox`, and a check that didn't run needs the command that failed and its error. Name each check that is missing. Do not edit files.

   In the same turn, start one more subagent for each review that applies:

   - `long-term-review` unless the change is small as `ticket-spec` says.
   - `database-review` if the branch changes the database schema, stored data or how the application reads or writes it, even for a small change like calling an existing query in a loop.

   Fill this prompt the same way, replacing SKILL with the review skill. Follow it with the spec's link when there is one and the requester's words, quoted:

   > Use the SKILL and architecture skills to review SCOPE/DIFF. The change exists to reach this outcome: OUTCOME. Do not edit files.

5. Handle their findings with the `review-findings` skill, and push again.
6. Open the PR as "The pull request" says, link it to the issue as `issue-tracking` says, and, unless AGENTS.md delegates the merge decision, ask for a person's review of the PR as the `asking-the-owner` skill's "Reviews by a person" says. An approval on the PR counts as their yes. Wait for the PR's checks, comments and that review, with whatever your host offers to wake you on them.

When a PR was opened without steps 1 to 5, run them now. New comments on a PR don't restart them: handle those as "Ready to merge" says.

## The pull request

The title says in plain words what changes for the people who use the project. Keep the description a briefing a reviewer can read in under a minute, and apply the `unslop` skill. Use this order:

- **Why:** follow the [requester’s reason](../technical-writing/SKILL.md#the-requesters-reason) and link the issue or spec when there is one.
- **How:** the approach in a few lines, in the design's own terms, not a list of files.
- **Database:** each change to a database's schema or stored data, with the reason for it. Leave it out when no database changes.
- **Watch for:** each thing a reviewer must know before merging, such as a breaking change, a behaviour that changes, a migration, a choice you made by yourself, or a check you could not run. Leave it out when there is none.
- **Proof:** one short line per check from step 2 naming what ran and its decisive result. Put raw command output or long verification logs inside a collapsible `<details>` block only when helpful, and never paste verbose passing logs inline. For CLI changes, include the command and the relevant output. Remove credentials and personal data from all evidence.

For a visual change, show the same states before and after, with a recording of changed interactions. Inspect every frame for private data before sharing. Use the host’s attachment uploader when available.

Otherwise upload the files with `--attach` on `gh pr create` or `gh pr edit`, run with the classic `repo`-scope token AGENTS.md names, so GitHub shows images inline and plays video. Write each file in the description as `![<state>](./<file>)`, a recording alone in its paragraph: `gh` replaces only those, so check with `gh pr view --json body` that no local path is left.

Without such a token, push the files in a commit no branch holds to `refs/evidence/<branch>`, on top of it when it exists, embed images by their `blob/<commit>/<file>?raw=true` URL, and for a recording embed a GIF of it and link the MP4.

When a later push changes what the description says, update it.

## Ready to merge

A PR is fully ready once every CI check on its head commit is green or skipped, every bot and human comment is fixed or answered, a person has said yes to it unless step 6 skipped the review, and it merges cleanly with the latest main.

- Merge or rebase main into the PR only when it conflicts: each push costs a full CI run.
- Keep the bot loop short. Handle the bots' comments with the `review-findings` skill in one push, and answer each one you don't act on, on the PR, with a reason. Don't wait for the bots to review again or resolve their comments. When a later bot round names a real bug or a design problem, fix it; answer anything else and merge.
- Human comments always get fixed or answered.

Merge it once it is fully ready. Merging may only add it to a merge queue: it has merged once it is on main, and when the queue drops it, fix why and queue it again. Close the issue as `issue-tracking` says and report as `.agents/handoff.md` says.
