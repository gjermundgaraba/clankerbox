---
name: blast-radius
description: "Find what a change could break somewhere else before it ships, beyond the diff, and prove the one fact it's safe because of by running real code instead of writing it up. Use for 'blast radius of X', 'what could this break', or reviewing a small diff you don't trust."
license: MIT
metadata:
  upstream-source: "https://github.com/cursor/plugins"
  upstream-path: "pstack/skills/blast-radius/"
  upstream-revision: "2dd5c0ccc5b207dc23a69759871a35954082cbf7"
  upstream-relationship: "adapted"
  upstream-license: "MIT"
  upstream-license-file: "LICENSE"
  upstream-baseline-kind: "recorded"
---

# Blast radius

Find what a change breaks somewhere else, before it ships. Use for "blast radius of X", "what could this break", or reviewing a small diff you don't trust yet.

Listing the callers is not the job. The agent can grep those in a second. The job is the breakage grep won't show you.

## Don't trust your own writeup

A blast-radius writeup that sounds right is worthless. It reads as convincing whether or not it's true. So don't hand back the writeup. Find the one or two facts the whole thing depends on and prove them by running code.

### How sure are you

For each fact the change's safety depends on, get it as far down this list as is cheap, and state how you proved it in plain words rather than by step number.

1. You said so. Worthless on its own.
2. You pointed at the line. A real `file:line`, or the library's own source.
3. You showed the bad case can't happen. You walked the failure step by step and it doesn't reach.
4. You ran it. A script or test that calls the real code and fails loud if you're wrong.
5. You reproduced it in the running app.

Running the real code usually takes one small script that imports the same library the app ships and calls the exact function you're worried about.

## Steps

1. Read the change. The diff, the symbols it adds, changes, and deletes, and what it now does differently, including the part the diff doesn't spell out. Pull the PR and its commits.
2. Find the one fact it's safe because of. Most changes that look risky are safe because of a single fact, like "this call only drops already-dead cache entries and does nothing else". Find that fact. If it holds, most risky cases are cleared at once. Spend your time here, not on a long list of maybes.
3. Look where grep stops. Read the source of the library you call, and check its pinned version and any local patch. Work out when things run: microtasks, fiber interruption and finalizers, Layer construction order, host restarts and delayed replies. Follow what a symbol search misses: the JSON an API returns, a DB column, a wire format, another language reading the same bytes, a feature flag, code three hops downstream.
4. Be honest about each risk. Give it a real chance of happening and a real cost if it does. Keep the risks you confirmed. List the ones you checked and cleared separately. Cite a real `file:line`, a search that finds nothing is still an answer, and never make up a caller or an API.
5. Prove the one fact. Write a script or test that runs the real code, run it, and report the decisive output line alongside a link or path to the script.

## What to hand back

- **Verdict and safety fact.** Open with `Safe`, `Risky` or `Unproven`, the one fact it's safe because of, how you proved it in plain words, and the decisive output line. If you couldn't prove it, say unproven.
- **What it does.** One or two lines on the non-obvious behavior change. Omit when the diff is already obvious.
- **Risks.** Each names how it breaks, the `file:line`, how likely and how bad, how to check, and the decisive proof line. Link the repro script or fold long outputs in `<details>` on GitHub instead of pasting walls of output inline. Omit when there are none.
- **Cleared.** One compact line naming what you checked and cleared. Omit if none.
- **Before you merge.** The cheapest test or repro that catches the real bug, naming or linking any script you wrote. Omit when nothing is needed.

Cite real code, and strip anything private before it goes anywhere public.

**Reply:** the writeup above, verdict first, with the one safety fact proven or marked unproven.
