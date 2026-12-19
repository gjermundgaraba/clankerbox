---
name: verify-machine-answers
description: Model-check, with TLA+ and TLC, that a clankerbox machine request's answer is true under every interleaving of concurrent requests, a control plane crash, a host restart, a partition and lost, repeated or late delivery of operations. Use when a change touches apps/server/src/chart.ts, machine-chart.ts, machines.ts, driver.ts, operations.ts, the store's advance, apps/host/src/operations.ts, or the SDK client's wait, before calling it done.
---

# Verify machine answers

## What it proves

**Property.** When the server records success for a create, start, retry,
stop or delete, the VM is what that request asked for. A running VM need
not have passed project startup. Only a successful hook report advances
startup. A failed or lost report blocks that hook until an explicit retry.
Only one command can be pending. A competing request gets `Busy`, not a turn
in a queue. The client reads its own command's saved outcome even after another
command has finished. A failed create leaves no VM behind, however late an old
delivery arrives. An operation runs at most once, however often it is
delivered. Every request gets an answer. All of that holds with the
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

The model is `model/MachineAnswers.tla`: one machine, its row, the operation in
flight, the host's runner, the network, and the clients. It writes no rule of
the row's own: each write is a lookup, `Row(row, event, op)`, in `model/Chart.tla`,
a table `scripts/export-chart.ts` generates by walking every leaf, wish, flag and
abstract event through the real chart, `apps/server/src/machine-chart.ts`, with
`applied`. So the chart TLC checks is the chart that compiles. A stale table
fails `apps/server/tests/machine-chart.test.ts`, with no Java. `check.sh` exports
it first. The export also gives the model the chart's words it reads by name:
`Resting`, the phases a wait ends on; `FailedCreate`, the leaves of a failed
create; and `Undone`. A rename of one fails `vp check` on `export-chart.ts`.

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
| `AuthorizedWake` | In `Drifting.cfg`, only a stopped read grants permission to wake. A lost report preserves it; a terminal report ends it. A repair may not power on a VM that stopped before the host acted. |
| `OnePass` | In both startup configs, each command leases the selected hook at most once. No lease without a pending command and no pending hook at rest on a made machine. |
| `Checkpoint` | In both startup configs, a fresh prepared running read leases the hook. Only its successful report clears the cursor. Failure or loss blocks it. Either way, read again before answering. |
| `FirstDelivery` | In `Startup.cfg`, a resend after losing inputs carries a refusal. The first delivery accepted for that ID wins, even after collection. A refusal never launches the hook. |
| `AllAnswered`        | (temporal, in `MachineAnswers.cfg`, both startup configs and `Drifting.cfg`) every request is answered, given fair scheduling |
| `EventuallyNoOrphan` | (temporal, in `Drifting.cfg`) a VM whose row went or rests undone is deleted, by the runtime's sweep |
| `RunsWhenWanted`     | (temporal, in `Drifting.cfg`) a machine wanted running runs, unless its row rests `lost`, or `failed` once a runtime call failed or its VM stopped by itself, which waits for a request to start it |

Only `Drifting.cfg` and `RetryDrift.cfg` set `Drifts`, and only the first sets
`LandsLate`. Elsewhere `RestTrue` and `NoOrphan` keep their whole strength.
`AnswerTrue` excuses two answers, and only these, as the result
is recorded from the row's phase and neither fault is in the row yet: an answer that
the machine runs, to a request made before its VM drifted stopped, given before
a read that saw the drift was decided; and an answer that the machine is gone,
given while a VM that landed late awaits the sweep. Once the sweep deletes that
VM, `late` is `LateSwept` and excuses nothing more.

## Run it

Use `--quick` for a two-client check in about a minute. Omit it for a full run.
Pass break names to `breaks.ts` to run only those cases.

```sh
.agents/skills/verify-machine-answers/scripts/check.sh --quick
.agents/skills/verify-machine-answers/scripts/check.sh
vpx .agents/skills/verify-machine-answers/scripts/breaks.ts
```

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
`hostOperation` and `deliveries`. Map each action to its code with the coverage
table.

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
- **The runtime changes the VM only in steps**, each change atomic. A step cut
  short may make its change or not, and reports `cancelled` only once it ended,
  which is what Tart's and smolvm's masked stops give. Only `Drifting.cfg` and
  `RetryDrift.cfg` allow an unasked stop. A host restart leaves the VM where it is.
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
  plane, and a make of a tombstoned instance fails with nothing made. A
  tombstone's day, its file and a restored control plane's make of it again
  rest on `apps/host/tests/platform/tombstones.test.ts` and the runtime
  contract's late-landing case; a wiped or second store, which keeps no
  tombstone, on `apps/server/tests/fleet.test.ts`.
- **The sequence fence is global.** The model's operation ID is its sequence,
  and the host's `highestSeqThisBoot` stands for the scope's sequence, which is
  one scope here. A fence per scope is the same for one machine.
- **Only a definite failure moves a row.** The move to another host on
  `Capacity` is out; the model's create has one host.
- **One operation per accepted request.** A pending command becomes
  `ready` inside the same transition that writes the terminal row or removes
  it. `Answer` reads that result later. Request fingerprints, replay by ID,
  expiry and a wait ending on an outage rest on tests. `Request` includes
  a start admitted with a live hold. Refusing a stale hold changes neither row
  nor operation. Reservation, renewal, expiry and revocation rest on tests.
- **A step may begin over a cut link.** `Decide` records a make or a delete with
  the boot it last knew, where a loop reads the host first for the boot its `read`
  event carries, and rests when it can't. The model is the wider of the two.

## What a pass doesn't cover

A pass says nothing of these, which rest on tests or on nothing:

- **One store and one control plane.** A second control plane over the same
  hosts, a wiped store and a restored backup are out. See README's leftovers.
- **One machine, one host, one instance.** Snapshot builds and
  publication, resize, placement and a move on `Capacity`,
  a host of another release or contract, and every other machine's loop are
  out.
- **No clock.** The two minutes a wait reads on before `Unavailable`, a command's seven days, a failed
  row's day and a tombstone's day are out: the model's faults end,
  and its fairness answers every request.
- **No crash, partition or lost delivery alongside drift or late make.**
  Each happens at most once.
- **The host's own rules beyond the fence:** the RAM budget, guest preparation and
  what a runtime does to a VM inside a step. `OnceOnly` counts launches per
  operation, not effects of user scripts. Tests cover the concrete refusal
  reason, hook order, selection changes across boots and the host's lock.

## Coverage and sync

Each model part stands for this code:

| Model                            | Code                                                                       |
| -------------------------------- | -------------------------------------------------------------------------- |
| `Row`, `To`, `Chart.tla`         | `apps/server/src/chart.ts` `applied`; `machine-chart.ts`, the whole chart  |
| `Phase`, `IsStep`                | `machine-chart.ts` `machineChart.phaseOf`, a leaf's `step`                 |
| `Wants`                          | `machine-chart.ts` `wants`, for a cut and for a failure                    |
| `Decide`                         | `machine-chart.ts` `read`; `machines.ts` `looking`; `chart.ts` `advancing` discards a read if the leaf changed before the write |
| `Create`                         | `apps/server/src/machines.ts` `plan`, `store.submit`, `store.acceptBuild`                |
| `Request`                        | `machine-chart.ts` `ask`, `retry`, `delete`; `commands.ts` `admission`, `commandOn`; `store.submit` |
| `Read`                           | `machine-view.ts` `stateOf`                                                |
| `Send`, `Cut`, `Delivery` | `apps/server/src/operations.ts` `poll`, `steps.ts` `machineStep` |
| `Collect`                        | `machine-chart.ts` `reported`, `lost`; `machines.ts` `following`; `operations.ts` `poll`, `collect`; `store.advance` |
| `Deliver`, `Repeat`, `Lose`      | `apps/host/src/operations.ts` `run`, its boot and sequence fence           |
| `HostStep`, `HostFail`           | `apps/host/src/operations.ts` `perform`, and `made` for a make, which may report it prepared |
| `HostCancel`                     | `apps/host/src/operations.ts` `cancel`, `ended`                            |
| `HostRestart`                    | a new process: `Operations.boot`, empty `entries` and `scopes`             |
| `Crash`, `Revive`                | a new process: the database stays, private inputs go; `machines.ts` start-up     |
| `Drift`                          | a provider stopping a machine unasked; the fake runtime's `drift` hook     |
| `LandLate`                       | a provider making a machine whose answer was lost; the fake's `landLate` hook |
| `hostKeepsTombstone`, `AdapterTombstoneSweep` | boat's `delete`, which buries its instance, and `make`, which refuses one buried; `apps/host/src/platform/boat/tombstones.ts` `bury`, `refuse` and its sweep |
| `Outcome`, `Complete` | `commands.ts` `outcomeOf` and `platform/sqlite.ts` `complete` |
| `Answer` | `packages/sdk/src/client.ts` `follow`, `finished` |

A change to the chart needs no change here: rerun `check.sh`, which exports it.
When any other covered function changes, update the matching action so the model
still describes the code, then rerun. Move the sync commit forward only after you have
read the changed code against the model at that commit. A passing check alone
doesn't move it.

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

`skip-undo` fails `Tombstoned` before `NoOrphan`: the remove an undo sends is
what buries the instance, so a row that rests undone without one holds a
retired instance no tombstone covers, before any VM need be left.

`make-never-given-up` and `restart-unnoticed` break `Collect`, which stands for
`poll`, outside the chart. An edge taken off the chart isn't a deadlock: `Collect`
clears the operation and `OpIsState` fails.
A break of the chart's `read` that rests a stopped machine settled fails
`RestTrue` before any liveness, so `drift-ignored` keeps the recheck turning
and has it never see the VM.

One break passes on purpose, and `breaks.ts` fails if it stops passing.

`stop-keeps-prepared` leaves `prepared` set across a stop. It broke nothing here,
as the stopped read that leases a wake clears it before the start, and the
VM in that config changes only under a step.

The chart has no generation. `Read` saves the leaf with the observation.
A request takes the row out of rest, so `Decide` cannot use a resting read to
answer that request. `RestTrue` excuses a drift only until a read taken after
it is decided.

Repeat this kind of break whenever you add an invariant. A check you haven't
seen fail proves nothing.
