---
name: verify-machine-answers
description: Model-check, with TLA+ and TLC, that a clankerbox machine request's answer is true under every interleaving of concurrent requests, a control plane crash, a host restart, a partition and lost, repeated or late delivery of operations. Use when a change touches apps/server/src/chart.ts, machine-chart.ts, machines.ts, driver.ts, operations.ts, machine-view.ts, commands.ts, the store's submit, holds, idle stops, idle-only starts or advance, apps/host/src/operations.ts, or the SDK client's wait, before calling it done.
---

# Verify machine answers

## What it proves

**Property.** When the server records success for a create, start, retry,
stop or delete, the VM is what that request asked for. A running VM need
not permit guest access or have passed project startup. A restricted read
still proves power for a stop, but cannot authorize guest work or complete
a running request successfully. Only a successful hook report advances
startup. A failed or lost report blocks that hook until an explicit retry.
Only one lifecycle command can be pending. A competing request gets `Busy`,
not a turn in a queue. The client reads its own saved outcome even after
another command finishes. A refusal never becomes a command while the receipt
is live. A disruptive change must displace all live holds with explicit force
or refuse. Promoting a reservation to a command hold leaves no gap in
protection. An idle stop needs a full interval without holds, even across a
restart. An idle-only start needs its own live reservation and a settled
idle stop at admission. Even a manual stop that finds the VM off
cancels that permission.
A failed create leaves no VM behind, however late an old
delivery arrives. An operation runs at most once, however often it is
delivered. The configs with `AllAnswered` also check that every request
gets an answer. These checks cover the
control plane killed at any moment, the host restarted, the link cut, and
deliveries lost, repeated or late, given the bounds below. On a runtime that
stops a VM unasked, or lands a make after its undo looked for it, the recheck
records the unexpected stop and waits for a start, and the runtime's own sweep deletes the
late VM, by the tombstone its delete left.

**Harm.** A user or agent told that a machine is stopped while it runs (or the
reverse) acts on a lie. A create that a crash left half done must neither leak
a VM nor run its scripts twice. A retry must not authorize a second attempt
after a crash or run a command with missing inputs.

**Why tests can't settle it.** The row, the operation and the VM live in three
places and change at different moments. A control plane can die between
recording an operation and sending it, or after the host finished and before
the report was stored. `apps/server/tests/crash.test.ts` checks a few such
orders. The model checks all of them.

`model/MachineAnswers.tla` and its extensions `model/Holds.tla`,
`model/IdleStop.tla` and `model/IdleWake.tla` model one machine,
its row, the operation in flight, the host's runner, the network, and the
clients. Each chart transition is a lookup, `Row(row, event, op)`, in
`model/Chart.tla`,
a table `scripts/export-chart.ts` generates by walking every leaf, wish, flag and
abstract event through the real chart, `apps/server/src/machine-chart.ts`, with
`applied`. The export includes the SDK's resting phases (`Phase` and
`isResting`), the leaves of a failed create and the undone leaf. The model
uses the real chart transitions for those inputs, but **constructs** the
corresponding operations. It does not check the store writes.

TLC checks these invariants and properties within the bounds below:

| Invariant            | In plain words                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `AnswerTrue`         | Success records the VM as asked at completion: running, stopped, gone                                      |
| `RestTrue`           | A row resting `settled` with no operation holds the VM it says, unless it drifted since a decided read |
| `OneCommand` | The machine has at most one pending command |
| `RestConfirmed` | A settled machine entered rest on a host read, never a step report alone |
| `NoOrphan`           | A failed create once undone, and a deleted machine, leave no VM but one that landed late             |
| `Tombstoned`         | Once the row went or rests undone after the create, the host keeps a tombstone of its instance, across restarts |
| `OnceOnly`           | Each operation runs at most once, however often it is delivered                                              |
| `FailedSays`         | A row resting `failed` carries its error                                                             |
| `OpIsState`          | An operation is in flight exactly while the row's leaf has a step                                    |
| `AuthorizedWake` | Only a stopped read grants permission to wake. In `Drifting.cfg` a lost report preserves it; a terminal report ends it. A repair may not power on a VM that stopped before the host acted. |
| `Guarded` | A restricted read leases no start or hook. A pending stop proceeds. A denied join or retry on a prepared machine fails without losing settlement or the hook cursor. A safe recheck clears the row error. |
| `OnePass` | In both startup configs, each command leases the selected hook at most once. No lease without a pending command and no pending hook at rest on a made machine. |
| `Checkpoint` | In both startup configs, a fresh running read permitting guest work on a prepared VM leases the hook. Only its successful report clears the cursor. Failure or loss blocks it. Either way, read again before answering. |
| `FirstDelivery` | In `Startup.cfg`, a resend after losing inputs carries a refusal. The first delivery accepted for that ID wins, even after collection. A refusal never launches the hook. |
| `AllAnswered`        | (temporal, in `MachineAnswers.cfg`, both startup configs and `Drifting.cfg`) every request is answered, given fair scheduling |
| `EventuallyNoOrphan` | (temporal, in `Drifting.cfg`) a VM whose row went or rests undone is deleted, by the runtime's sweep |
| `RunsWhenWanted`     | (temporal, in `Drifting.cfg`) a machine wanted running runs, unless its row rests `lost`, or `failed` once a runtime call failed or its VM stopped by itself, which waits for a request to start it |

In `Holds.cfg`, TLC also checks:

| Invariant | In plain words |
| --- | --- |
| `StrictSuccess` | Every success, including a completed no-op before the client reads it, matches the VM at commit. No drift exceptions. |
| `ForceOnly` | Force cannot bypass a busy machine. Only a forced change may displace holds, and then all of them. An ordinary held stop cannot wait for release to gain admission. A restricted probe counts as running, even under force. |
| `Conversion` | Promotion needs a live reservation and no lifecycle work in progress. The same tokens protect the machine before and after the write. |
| `CommandRows` | Each consumed reservation has exactly one command row until its process is confirmed gone or a forced change is accepted. |
| `ConditionalWake`, `NoResurrection` | The start needs its own unconsumed live token at admission. An ended token stays ended. |
| `NoHeldLease` | No stop or removal lease and live hold coexist, in either order. |
| `Frozen` | A bound request keeps its input and result through replay, competing deliveries and restart. |
| `Fresh` | No stale probe admits work. No stale read changes the row or leases a step. |
| `HeldWake` | The same rule as `AuthorizedWake` for every transition except the external power-on itself. |
| `HeldRestTrue`, `ViewTrue` | Only actual external drift can explain a mismatch at rest. An unexpected power change never shows settled. A missing sample shows lost even after a denial. Otherwise a restricted observation or a stored error at rest shows failure, never ready. |
| `RepairRequired` | After an external power-on, a fresh unrestricted running read for a start leases repair, without wake permission. |
| `Corrected` | After the last hold ends, fair recovery, reads and host steps correct an unexpected power-on unless another hold, change of intent or terminal failure intervenes. |

In `IdleStop.cfg`, TLC checks `OneCommand`, `CommandRows`, `NoHeldLease`,
`StrictSuccess`, `OnceOnly`, `Frozen`, `Fresh` and:

| Check | In plain words |
| --- | --- |
| `Countdown` | A tracked command or stopped intent leaves no deadline. Without holds, the remaining time matches the uninterrupted idle interval. |
| `IdleOnly` | Only a settled machine wanted running can take an idle stop, once, after a full quiet interval. No live hold, force or displacement. |
| `IdleAdmitted` | A settled machine wanted running without holds gets a pending idle stop unless a new hold intervenes. |
| `IdleCompleted` | Under fair recovery an accepted idle stop gets a result, success or failure. |

In `IdleWake.cfg`, TLC checks `OneCommand`, `StrictSuccess`, `OnceOnly`,
`NoHeldLease`, `Guarded`, `Frozen`, `Fresh`, `AuthorizedWake` and:

| Check | In plain words |
| --- | --- |
| `IdleOrigin` | The idle marker lasts from idle stop admission to the first accepted start or manual stop, including a no-op. Refusal, replay and restart leave it alone. |
| `IdleAdmission` | A fresh request gets `HoldLost` without its reservation, or `Busy` if the reservation is live but the machine is busy. Only a settled idle stop admits a start, so at most one visitor wins. Other resting machines return `NotIdle`. |

In `Drifting.cfg` and `RetryDrift.cfg`, `AnswerTrue` excuses two answers
when the row hasn't learned of the fault: an answer that
the machine runs, to a request made before its VM drifted stopped, given before
a read that saw the drift was decided; and an answer that the machine is gone,
given while a VM that landed late awaits the sweep. Once the sweep deletes that
VM, `late` is `LateSwept` and excuses nothing more.

## Run it

Use `--quick` for a two-client check in about a minute. Omit it for a full run.
Pass break names to `breaks.ts` to run only those cases. It rejects any
unknown name before running a case. Omit names to run them all.

```sh
.agents/skills/verify-machine-answers/scripts/check.sh --quick
.agents/skills/verify-machine-answers/scripts/check.sh
vpx .agents/skills/verify-machine-answers/scripts/breaks.ts
```

`check.sh` exports to scratch and rejects a stale `model/Chart.tla` before
starting TLC. The table test in `apps/server/tests/machine-chart.test.ts`
checks the same file without Java. For an intended change, regenerate with
`vpx .agents/skills/verify-machine-answers/scripts/export-chart.ts` and inspect
the diff before rerunning.

`check.sh` and `breaks.ts` run TLC through `scripts/tlc.sh`, which holds its
flags. It needs Java 11 or later on `PATH` and `curl`, and downloads
`tla2tools.jar` v1.8.0 to `clankerbox-tla/` under `$XDG_CACHE_HOME`, or
`~/.cache` when that is unset, and keeps it there. That
tag is a rolling prerelease that TLA+'s CI rebuilds from master on every push,
so a machine runs the build it first fetched; delete the jar to take the latest.
Each `check.sh` run copies `model/` into a fresh directory under `$TMPDIR` and
runs TLC there, so parallel runs never share files and `model/` stays clean. It
prints TLC's verdict and distinct state count for each config. A pass deletes
the directory. Any other result keeps it and prints the paths of `tlc.out`, the
full output, and of `trace.json`, the counterexample, when there is one; delete
it once you have read them.

Exit 0 is a pass, 12 a violated invariant, 13 a violated action or temporal
property, which `tlc.out` names, and 11 a deadlock: a row no action can move.
Anything else means the model or the tools are broken.

## Reading a trace

`tlc.out` lists the counterexample as numbered states. Each state's header
names the action that led to it, such as `<Collect line ...>`, followed by
every variable's value. `trace.json` holds the same states as data. Read it
state by state: the action, then what changed, mostly `row`, `vm`,
`hostOperation` and `deliveries`. In `Holds.cfg`, TLC labels transitions
`HeldNext`. Compare `holds`, `commands`, `requests` and the revision of each outstanding
read or probe. In `IdleStop.cfg`, compare `leases` (time left per reservation)
and `due` (time to the forecast) with `quiet`, the number of ticks spent
without a hold, capped at the timeout. In `IdleWake.cfg`, compare `idleStopped`
with the requests: `automatic` is the idle stop, `manual` the competing stop
and the token numbers identify the starts. Map each action to its code
with the coverage table.

## Bounds and assumptions

A pass covers this scope, and only it:

- **One machine**, created once. Snapshot operations and resize
  are out, so a resize operation's `to`, a resize's stop and
  start of a running machine, and recovery of actual sizes after a lost resize,
  rest on `apps/server/tests`. A make's report may
  say it prepared the machine, as a copy's does, so the row rests with no start;
  `CanSend` checks whether its inputs are still available.
- **The table holds what the model holds of a row**: its leaf, wish, `prepared`,
  `booting`, whether it has an error, and one hook pending, blocked or complete.
  An `S` entry overrides the ordinary `E` entry for a cursor and boot permission.
  The startup configs never wake a VM, so the table needs no combination of a
  pending or blocked hook and `booting`. Without either entry the row stays
  unchanged. `resize`, `ran`, a report's `fallback` and the rest of what a report
  tells rest on `machine-chart.test.ts`.
- **`Restricts` in `Drifting.cfg`, both startup configs, `Holds.cfg`,
  `IdleStop.cfg` and `IdleWake.cfg`**: every observation of a running VM can independently deny
  guest work, even indefinitely. This is not a power change or a read fault.
  A decision uses the observation it commits, not one lost in a crash. Provider
  metadata and the host's checks inside a step rest on tests. The model
  cannot rule out a change between a check and use.
- **`MachineAnswers.cfg`**: one client beside the creator, with one of each
  fault: a step or read that fails, a control plane crash, a partition, a host
  restart and a lost delivery, and nine operations. Every invariant and
  `AllAnswered` hold over every reachable state. A run takes about 5 minutes.
- **`Startup.cfg`**: a prepared clone with one selected initializer and one
  competing retry. Two step or read faults, one control plane crash, one host
  restart, five operations. A read fault may briefly report a running VM missing:
  the next read can see it running again, without authorizing another launch.
  Delivery may be delayed or repeated. No partition, dropped delivery or drift.
  A crash can lose the command's environment, not the pinned clone source.
  A retry has its own inputs. `startup` and `inputsLost` distinguish executable
  work and refusal on the wire under the **same** ID, boot and sequence. Both
  may be in flight at once. All blocking reasons collapse to one state.
- **`RetryDrift.cfg`**: the same prepared clone and initializer with two retry
  callers, one step or read fault, one unasked stop and four operations.
  No crashes or restarts, partitions or dropped deliveries. The other
  configs select no startup hooks.
- **`Holds.cfg`**: a settled running or stopped VM. One request ID for
  stop or delete, ordinary or forced, and a second for a start conditional
  on the first reservation. These reuse the creator and client slots
  respectively. Either request can arrive repeatedly. The request
  record stands for its durable binding: matching and conflicting replays
  both leave it alone. A duplicate can win while a held stop probes. One
  probe and one passive or command read can be in flight together. Two
  tokens can overlap or follow each other. One control plane crash discards
  reads and probes, not committed receipts or holds. One command step can
  fail. Up to three leases, no hook, host restart, partition or lost host
  delivery.
- **Both tokens in `Holds.cfg` can become command holds.** With no clock,
  renewal leaves a reservation live. Release and expiry share a transition.
  Each token stands for a distinct terminal. Promotion models the store
  write, not the earlier guest check: the VM can have stopped since then.
  `holds` tracks which tokens should still protect a command (`consumed`);
  `commands` models the actual rows. Confirmed exit can arrive at any time
  after commit, including after a crash, or never. A duplicate or refused
  promotion, a late regular release and an inconclusive observation leave
  the state unchanged. Check process identity, exit during handoff,
  dispatch and conflicts on the same terminal in tests.
- **External power in `Holds.cfg`**: one unasked stop at rest, even after a
  running sweep, and one external power-on before a sample. The power-on
  can follow initial stopped rest, a committed stop (including a held probe
  that settles in one write) or a recorded unexpected stop. The old sweep
  must not lease a stop after release. The model excludes power changes
  during a probe or accepted command. A revision fences intervening writes,
  not external changes between a final sample and its commit. The model
  checks permission to wake, not the boot counter. `ViewTrue` also projects a
  hypothetical missing sample at each settled row, including after a denial;
  it does not simulate an external disappearance.
- **`IdleStop.cfg`**: one running settlement, two tokens as in `Holds.cfg`
  and one competing start that checks the running VM without restarting it.
  One crash and one possible stop failure, no drift or host restart. The
  creator slot tracks the internal stop, not a caller receipt. Sweeps can
  repeat through admission and completion. A skipped sweep changes nothing.
  One stop lease; no subsequent resume.
- **Time in `IdleStop.cfg` only.** A lease and the timeout each last two ticks.
  Renewal restores the full lease. A tick advances time even during downtime,
  expires leases at equality and counts toward idle only if the machine was
  already unheld. Tracked commands need confirmed exit, which may never come.
  Time, recovery, driver work and continuously eligible sweeps are weakly fair.
  The model assumes one machine gets a turn. Clock arithmetic, page selection,
  config changes and arming at actual startup rest on tests.
- **`IdleWake.cfg`**: start at one due sweep on an unheld running machine.
  Two visitors can each reserve once and request an idle-only start even
  without a hint, or after it goes stale. One ordinary or forced manual
  stop can race either start, including a held probe. Requests can replay.
  One control plane crash, one step failure and up to three operations.
  Release includes expiry. No promotion, drift, host restart, partition,
  dropped delivery or second idle interval. Check migration, reservation
  hints, SDK joins and app authorization outside the model.
- **`TwoClients.cfg`**: two clients beside the creator, with a crash and a
  partition and no other fault, and seven operations. Every invariant holds over
  every reachable state. A run takes about 1 minute. `AllAnswered` is not
  checked here.
- **`ThreeClients.cfg`**: three clients beside the creator, with no fault, and
  five operations. Every invariant holds over every reachable state. A run
  includes three callers racing for the next command after a success.
- **Both at once is out of reach.** When last tried, two clients with every
  fault ran for about 40 minutes, past 150 million distinct states, with no
  violation and its queue still growing, and was stopped. That is evidence, not
  a proof.
- **The first make is recorded with the machine.** `Create` takes the chart's
  first read and assigns a step in the same write. A host restart between
  placement and commit is covered by restarting it before delivery.
- **A crash can lose a make's input.** A builder that needs scripts or
  environment values lost in a control plane crash cannot be sent after it. A working machine can
  still use its pinned snapshot. `Crash` checks both, and once the input is
  lost a restart cannot bring it back.
- **The runtime changes the VM only in steps**, each change atomic.
  Only `Drifting.cfg`, `RetryDrift.cfg` and `Holds.cfg` allow an unasked stop.
  A host restart leaves the VM where it is.
  The model calls a `start` delivery with `wake: false` a `repair`: if the VM
  has stopped, the host refuses. After a lost report a fresh stopped read can
  lease a wake.
  A start can fail after boot, during guest verification, leaving the VM running.
- **`Drifting.cfg`**: one client beside the creator, a step or read that fails,
  a host restart, and nine operations, with `Drifts` and `LandsLate` set. `Drift` stops a
  running VM once, at any moment. `LandLate` makes a VM once, of a make that
  failed, or was running when its host restarted, before it made one; the VM
  lands at any later moment, also after the undo's remove found nothing. Every
  invariant, `AllAnswered`, `EventuallyNoOrphan` and `RunsWhenWanted` hold over
  every reachable state. A run takes about 2 minutes. A crash, a partition and
  a lost delivery are out: with them too, it passed 6.8 million distinct states
  in 10 minutes with its queue still growing, and was stopped.
- **The sweep is the runtime's own.** A remove's step that ends done leaves
  `hostKeepsTombstone` set for good, whatever its search found, and a host
  restart keeps it, as it lies on disk. `AdapterTombstoneSweep` deletes the VM
  at any moment while `hostKeepsTombstone` is set, with or without the control
  plane, and a make of a tombstoned instance fails with nothing made. Persistence across an empty sweep and restart and a restored control plane's make of it again
  rest on `apps/host/tests/platform/tombstones.test.ts` and the runtime
  contract's late-landing case; a wiped or second store, which keeps no
  tombstone, on `apps/server/tests/fleet.test.ts`.
- **One sequence fence.** The model's operation ID is its sequence.
  `highestSeqThisBoot` tracks the one machine in the model. Keeping separate
  fences for different machines and copies rests on the host operations tests.
- **Only a definite failure moves a row.** The move to another host on
  `Capacity` is out; the model's create has one host.
- **One result per accepted request.** A pending command becomes
  `ready` inside the same transition that writes the terminal row or removes
  it. `Answer` reads that result later. Concrete fingerprints, SQL, receipt
  and hold lifetimes and a wait ending on an outage rest on tests.
  `Holds.cfg` and `IdleWake.cfg` model reservations, replay and revocation.
  `IdleStop.cfg` models reservations without replay or revocation.
- **A step may begin over a cut link.** `Decide` records a make or a delete with
  the boot it last knew, where a loop reads the host first for the boot its `read`
  event carries, and rests when it can't. The model is the wider of the two.

## What a pass doesn't cover

A pass says nothing of these, which rest on tests or on nothing:

- **The store, polling and cancellation.** Check the actual SQL writes,
  lease acquisition and release, host addressing, response identity and
  terminal results on resend in tests. `Collect` abstracts the matching
  result and its commit. Competing commands cannot cut a step short here.
  Cancellation during builder discard belongs to served tests.
- **One store and one control plane.** A second control plane over the same
  hosts, a wiped store and a restored backup are out. See README's leftovers.
- **One machine, one host, one instance.** Snapshot builds and
  publication, resize, placement and a move on `Capacity`,
  a host of another release or contract, and every other machine's loop are
  out.
- **No wall clock.** The two minutes a wait reads on before `Unavailable`, a command's seven days and a failed
  row's day are out: the model's faults end,
  and only the configs with `AllAnswered` check that every request gets an
  answer.
- **No partition or lost delivery alongside drift or late make.**
  Only `Holds.cfg` combines a crash with drift.
- **The host's own rules beyond the fence:** the RAM budget, guest preparation and
  what a runtime does to a VM inside a step. `OnceOnly` counts launches per
  operation, not effects of user scripts. Tests cover the concrete refusal
  reason, hook order, selection changes across boots and the host's lock.

## Coverage and sync

Each model part stands for this code:

| Model                            | Code                                                                       |
| -------------------------------- | -------------------------------------------------------------------------- |
| `Row`, `To`, `Chart.tla`         | `apps/server/src/chart.ts` `applied`; `machine-chart.ts`, the exported inputs  |
| `Phase`, `IsStep`                | `machine-chart.ts` `machineChart.metaOf`, a leaf's `step`                 |
| `Decide`, `Apply` | `machine-chart.ts` read transition and the store's revision and hold checks before leasing a step |
| `Hold`, `Release`, `Submit`, `Accept`, `Refuse` | `commands.ts` and `platform/sqlite.ts` reservation and command admission, receipts and held stop probe |
| `Promote`, `ConfirmExit` | `platform/sqlite.ts` reservation consumption and command release |
| `Refresh`, `Tick` | `platform/sqlite.ts` idle forecast on hold changes and the passage of time, independent of expired-row cleanup |
| `Sweep`, `Record` | `platform/sqlite.ts` due selection and accepted command write, `commands.ts` ordinary stop admission |
| `WakeNext`, `CanWake`, `Visit` | `platform/sqlite.ts` idle marker writes and conditional start admission in `submit` |
| `Shown`, `Ready` | `machine-view.ts` projection of a live observation |
| `Create`                         | `apps/server/src/machines.ts` `plan`, `store.submit`, `store.acceptBuild`                |
| `Request`                        | `machine-chart.ts` `ask`, `retry`, `delete`; `commands.ts` `admission`, `commandOn`; `store.submit` |
| `Read`, `Observations` | `machine-view.ts` `stateOf`                                                |
| `Send`, `Delivery` | `apps/server/src/operations.ts` `poll`, `steps.ts` `machineStep` |
| `Collect`                        | `machine-chart.ts` `reported`, `lost`; `machines.ts` `following`; `operations.ts` `poll`, `collect`; `store.advance` |
| `Deliver`, `Repeat`, `Lose`      | `apps/host/src/operations.ts` `run`, its boot and sequence fence           |
| `HostStep`, `HostFail`           | `apps/host/src/operations.ts` `perform`, and `made` for a make, which may report it prepared |
| `HostRestart`                    | a new process: `Operations.boot`, empty `entries` and `fences`             |
| `Crash`, `Revive`                | a new process: the database stays, private inputs go; `machines.ts` start-up     |
| `Drift`, `Reverse` | external changes of power |
| `LandLate`                       | a provider making a machine whose answer was lost; the fake's `landLate` hook |
| `hostKeepsTombstone`, `AdapterTombstoneSweep` | boat's `delete`, which buries its instance, and `make`, which refuses one buried; `apps/host/src/platform/boat/tombstones.ts` and the permanent keys in `apps/host/src/platform/boat/claims.ts` |
| `Outcome`, `Complete` | `commands.ts` `outcomeOf` and `platform/sqlite.ts` `complete` |
| `Answer` | `packages/sdk/src/client.ts` `follow`, `rested` |

Compare the source against the last model edit, including local changes:

```sh
base=$(git log -1 --format=%H -- .agents/skills/verify-machine-answers/model)
git diff "$base" -- apps/server/src apps/host/src/operations.ts packages/sdk/src
```

Review changes against the table. Update affected actions and bounds and
report anything left unverified. A green run alone cannot establish sync.

## Reading a failure

1. Read the counterexample (see Reading a trace): the shortest path to the
   violated invariant, state by state.
2. Map each step's action name to its code with the coverage table, and
   replay the order against the real code.
3. **A real bug** is an order the code allows. Report it in the code's words,
   for example: "the control plane records a make, dies, comes back with no
   script; the host never had it; the row must be undone, and the remove's higher
   sequence must fence a late delivery". Don't weaken the invariant or the model
   to make it pass, and don't change product code unless asked.
4. **A modeling error** is a step the code can't take. Fix that action and say
   what you fixed.
5. **An intended change** (new semantics) updates the action and, if the
   promise itself changed, the invariant and this file's plain-words statement.

## Proven able to fail

`scripts/breaks.ts` breaks a copy of the chart or the model, re-exports the table
and runs TLC, for each row here, and stops at an edit that finds nothing to
change.

| Break                                                                          | In    | Config               | Violated             |
| ------------------------------------------------------------------------------ | ----- | -------------------- | -------------------- |
| `ask-keeps-rest`: `ask` leaves the row at rest                                 | chart | `TwoClients.cfg`     | `RestTrue`           |
| `start-rests`: a start's report rests the row settled without a new read       | chart | `TwoClients.cfg`     | `RestConfirmed`           |
| `read-fails-rests`: a read that fails writes a rest                            | chart | `MachineAnswers.cfg` | `RestConfirmed`           |
| `prepared-make-rests`: a prepared make's report rests the row settled without a read | chart | `TwoClients.cfg` | `RestConfirmed`         |
| `skip-undo`: a failed make skips undoing and rests undone                      | chart | `MachineAnswers.cfg` | `Tombstoned`         |
| `silent-failure`: failing a step records no error                              | chart | `MachineAnswers.cfg` | `FailedSays`         |
| `report-enters-step`: a report enters a leaf with a step                       | chart | `TwoClients.cfg`     | `OpIsState`          |
| `repair-wakes`: the host powers on a VM for a repair | model | `Drifting.cfg` | `AuthorizedWake` |
| `replay-startup`: observing a failed hook leases it again | chart | `Startup.cfg` | `OnePass` |
| `lost-startup-succeeds`: a lost hook report clears the cursor | chart | `Startup.cfg` | `Checkpoint` |
| `stale-retry`: a running read from before the retry leases the hook | model | `Startup.cfg` | `Checkpoint` |
| `late-original-wins`: a late runnable delivery replaces an accepted refusal | model | `Startup.cfg` | `FirstDelivery` |
| `no-fence`: the host accepts any delivery, with no sequence or boot fence      | model | `TwoClients.cfg`     | `OnceOnly`           |
| `answers-unrested`: a client answers without waiting for rest                  | model | `TwoClients.cfg`     | `AnswerTrue`         |
| `allow-overlap`: accept a second request while a command is pending | model | `TwoClients.cfg` | `OneCommand` |
| `make-never-given-up`: a make the host never got is never given up             | model | `MachineAnswers.cfg` | deadlock             |
| `restart-unnoticed`: a host restart isn't noticed                              | model | `MachineAnswers.cfg` | `AllAnswered`        |
| `no-sweep`: the sweep never runs                                               | model | `Drifting.cfg`       | `EventuallyNoOrphan` |
| `sweep-untombstoned`: the sweep deletes with no tombstone                      | model | `TwoClients.cfg`     | `RestTrue`           |
| `tomb-if-found`: a remove buries only an instance whose VM it found            | model | `Drifting.cfg`       | `Tombstoned`         |
| `tomb-in-memory`: a host restart forgets its tombstones                        | model | `Drifting.cfg`       | `Tombstoned`         |
| `drift-ignored`: the recheck of a settled row reads the row, not the VM        | model | `Drifting.cfg`       | `RunsWhenWanted`     |
| `repeated-ask-rests`: a request for what a row already wants keeps its rest    | chart | `Drifting.cfg`       | `AnswerTrue`         |
| `drift-rests`: a VM seen stopped without a request still reads `settled`        | chart | `Drifting.cfg`       | `RestTrue`           |
| `restricted-success`: save success for a denied join because the row settled | model | `IdleStop.cfg` | `Guarded` |
| `restricted-launch`: let a restricted read launch startup | chart | `Startup.cfg` | `Guarded` |
| `restricted-stuck`: make a stop wait for guest permission | chart | `IdleStop.cfg` | `Guarded` |
| `restricted-ready`: show a restricted guest as ready | model | `Holds.cfg` | `ViewTrue` |
| `restricted-unknown`: refuse a forced stop for lack of guest access | model | `Holds.cfg` | `ForceOnly` |
| `idle-early`: admit one tick too soon | model | `IdleStop.cfg` | `IdleOnly` |
| `idle-through-command`: treat no deadline as due and check only reservations | model | `IdleStop.cfg` | `IdleOnly` |
| `idle-force`: make the internal stop forced | model | `IdleStop.cfg` | `IdleOnly` |
| `idle-overlap`: admit while a start checks power | model | `IdleStop.cfg` | `OneCommand` |
| `idle-ignore-renewal`: renew without refreshing the forecast | model | `IdleStop.cfg` | `Countdown` |
| `idle-forgotten`: skip sweeps after restart | model | `IdleStop.cfg` | `IdleAdmitted` |
| `idle-missed-wake`: allow a pending step to go unsent after restart | model | `IdleStop.cfg` | `IdleCompleted` |
| `noop-keeps-idle`: an already-satisfied manual stop leaves the marker set | model | `IdleWake.cfg` | `IdleOrigin` |
| `refusal-clears-idle`: a refused request clears the marker | model | `IdleWake.cfg` | `IdleOrigin` |
| `wake-after-manual`: admit on stopped settlement alone | model | `IdleWake.cfg` | `IdleAdmission` |
| `wake-after-failure`: admit after an idle stop that failed | model | `IdleWake.cfg` | `IdleAdmission` |
| `unguarded-delete`: delete ignores live holds | model | `Holds.cfg` | `ForceOnly` |
| `held-stop-waits`: an ordinary held probe admits a stop after release | model | `Holds.cfg` | `ForceOnly` |
| `force-keeps-token`: force displaces only the first token | model | `Holds.cfg` | `ForceOnly` |
| `noop-revokes`: a forced no-op revokes | model | `Holds.cfg` | `ForceOnly` |
| `force-overlap`: force bypasses a pending command | model | `Holds.cfg` | `OneCommand` |
| `renew-after-revoke`: renewal restores an ended token after forced work fails | model | `Holds.cfg` | `NoResurrection` |
| `revoked-wake`: a different reservation suffices to wake | model | `Holds.cfg` | `ConditionalWake` |
| `busy-promotion`: promote during a pending start | model | `Holds.cfg` | `Conversion` |
| `revoked-promotion`: promote an ended token after a force request | model | `Holds.cfg` | `Conversion` |
| `consumed-wake`: wake with a consumed token | model | `Holds.cfg` | `ConditionalWake` |
| `promotion-gap`: consume the reservation before inserting the command row | model | `Holds.cfg` | `CommandRows` |
| `release-command`: a late ordinary release deletes a command row | model | `Holds.cfg` | `CommandRows` |
| `exit-clears-all`: one exit clears both command rows | model | `Holds.cfg` | `CommandRows` |
| `force-keeps-command`: force leaves command rows behind | model | `Holds.cfg` | `CommandRows` |
| `passive-stop-command`: a passive stop checks only reservations | model | `Holds.cfg` | `NoHeldLease` |
| `replay-refusal`: forget a refusal after release | model | `Holds.cfg` | `Frozen` |
| `overwrite-winner`: a late probe replaces a receipt | model | `Holds.cfg` | `Frozen` |
| `passive-stop-held`: a passive lease ignores a live hold | model | `Holds.cfg` | `NoHeldLease` |
| `stale-passive`: compare only the leaf on a delayed read | model | `Holds.cfg` | `Fresh` |
| `stale-probe`: allow a stale running probe | model | `Holds.cfg` | `Fresh` |
| `stop-keeps-prepared`: a stopped settlement reuses preparation | chart | `Holds.cfg` | `RepairRequired` |
| `drift-keeps-prepared`: an unexpected stopped read keeps preparation | chart | `Holds.cfg` | `RepairRequired` |
| `missing-denied`: a stored denial masks missing power | model | `Holds.cfg` | `ViewTrue` |
| `reverse-settled`: show unexpected power-on as settled | model | `Holds.cfg` | `ViewTrue` |
| `ignore-reverse`: never correct a power-on | model | `Holds.cfg` | `Corrected` |
| `guess-stopped`: accept a failed check as stopped | model | `Holds.cfg` | `StrictSuccess` |
| `force-through-unknown`: force admits a stop after a failed check | model | `Holds.cfg` | `ForceOnly` |

`skip-undo` fails `Tombstoned` before `NoOrphan`: the remove an undo sends is
what buries the instance, so a row that rests undone without one holds a
retired instance no tombstone covers, before any VM need be left.

`make-never-given-up` and `restart-unnoticed` break `Collect`, which stands for
`poll`, outside the chart. An edge taken off the chart isn't a deadlock: `Collect`
clears the operation and `OpIsState` fails.
A break of the chart's `read` that rests a stopped machine settled fails
`RestTrue` before any liveness, so `drift-ignored` keeps the recheck turning
and has it never see the VM.

`stop-keeps-prepared` breaks the stopped **read**, not the stop report.
A held probe can settle without a report. If power returns externally,
a conditional start must verify the new boot before it can succeed.

A held stop in `Holds.cfg` or `IdleWake.cfg` can stay at rest. In these
configs and `IdleStop.cfg`, `Apply` also checks the revision. Unchanged
sweeps and hold updates leave that revision alone.

Repeat this kind of break whenever you add an invariant. A check you haven't
seen fail proves nothing.
