# Handoff

What passes between the agents that work in the repository: what a spec review brief holds, when a ticket's agent reports and in what shape, and who merges. The coordinator is whatever starts one agent session per issue and posts the project's news; a ticket's session starts its own reviewers as subagents, whose final response is their reply, and reports to whatever started it, by the route its brief gives.

## A spec review brief

The ticket's agent starts the spec reviewers as `ticket-spec` says. Each brief holds:

- the repository and the review skill to load;
- the spec and, when available, the issue's key and title;
- the files the spec changes, on origin's main;
- the requester's words, quoted, as the ticket brief gave them;
- the neighbouring tickets.

The briefs for reviews of a built branch are in `landing-a-change`.

## When to report

A ticket's agent reports to the coordinator twice: once its spec is reviewed, with the decisions it made, if it writes one; and once its PR has merged and the issue's "Done when" is met.

## The report

A ticket's report starts with a link to its session where the host gives one, attaches any relevant evidence, and keeps the parts below short. Link the PR instead of restating its diff or every green check.

- **Result:** what merged, with the PR link and the issue Done, and why it had no spec if none. Add a one-line summary of checks that ran, detailing only failures or skips. Summarize the review as `review-findings` says.
- **Not done:** each check you could not run, with the command that failed and its error, and any part of the work you left out and why. Omit when empty.
- **Where:** the merge commit on main.
- **Next:** what a person must do, and rebase notes for neighbours. Omit when none.

Name each choice the agent made by itself plainly, including a person's review it skipped: the coordinator lists them in its merge post for a person to veto.

A spec report holds the spec's link, the decisions the spec made, each in one line, and whose yes it waits for, or why it skipped a person's review.

## Who merges

Nothing reaches main except through a merged PR, and the ticket's agent merges its own, as `landing-a-change` says. Ship means open or update the PR.
