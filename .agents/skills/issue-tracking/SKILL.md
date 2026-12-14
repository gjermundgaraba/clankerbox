---
name: issue-tracking
description: "Keep issues scoped, linked and up to date. Load before filing, updating, linking or closing an issue."
---

# Issue tracking

## Filing

- File an issue only for work that itself changes something, such as code, docs or settings. A review, research, investigation or plan gets no issue of its own; each change it leads to gets one. A small fix, such as one sentence in AGENTS.md, needs a PR but no issue.
- Before filing, search the project's issues in every state, closed and canceled included, and read why a match closed: closing alone doesn't mean the work was done. Reuse an issue that tracks the same work instead of filing another.
- Describe the request briefly, following the [requester’s reason](../technical-writing/SKILL.md#the-requesters-reason). Include the scope, any blockers and "Done when". Omit the history.
- A ticket planned as several smaller ones gets them as sub-issues of one ordinary parent issue, not a project of its own. The parent stays open until they are done.
- Follow-up work found during or after a ticket is never a sub-issue. File it as its own issue, related to the ticket it came from, so an issue marked Done never has open sub-issues.
- When you file or update an issue, add or update its links: blocked by and blocking for work that has to land first, and related for an issue whose code or scope this one changes or is changed by. The links record the order, and "Depends on" says why. The coordinator starts tickets by these links.

## Progress

Follow the project's workflow. Link the PR when it opens. Close the issue once the change has merged and meets "Done when". Leave a short note linking the PR and saying how the change was checked.
