---
name: verify-clankerbox
description: Prove a clankerbox change the way a user sees it, by driving the built `clankerbox` CLI, from a scratch HOME, against a real control plane over real hosts served on the fake runtime. Use after changing a command, the client, a contract, routes, the server or a host, to show the change working end to end before calling it done, or to kill the control plane or a host mid-step; not a proof of anything smolvm or Tart does.
---

# Verify clankerbox

The user's surface is the `clankerbox` CLI talking to a control plane over a private Unix socket.
`apps/host/tests/serve.ts` serves a real host (operations, routes, HTTP) over the
fake runtime the host's tests use, and `apps/server/tests/serve.ts` a real
control plane (store, loops, routes, HTTP) over those hosts, with real HTTP
between them. The CLI is the built `apps/cli/dist/clankerbox.mjs`, run with
`HOME` set to a scratch directory the server made. It reads its default config
path there and keeps its SSH config there, as a user's does, and never touches
yours.

`apps/cli/tests/stack.test.ts` already runs most flows this way in CI, from
source and with `--config`. This skill adds the built CLI, the default config
path with its SSH config sync, killed processes, and a place to drive the exact
change you made. [`features/README.md`](features/README.md) maps each feature to
its CI test and to the commands that drive it here.

Linux or macOS, with `vp install` done.

```sh
S=.agents/skills/verify-clankerbox/scripts
RUN=$($S/launch.sh)                  # or: $S/launch.sh tart, $S/launch.sh smolvm 8192 2, $S/launch.sh fixed:1,smolvm:1
cb() { "$S/cb.sh" "$RUN" "$@"; }
cb snapshot build "$RUN/recipes/web.yaml"
id=$(cb create --snapshot web --cpu 2 --memory-mib 4096 --disk-gib 80)
cb get "$id" --json
$S/cleanup.sh "$RUN"
```

## Launch

`launch.sh [fleet] [ram-budget-mib] [hosts]` records the tree of the sources
it builds, builds the Rust guest and CLI, makes a fresh run directory under `$TMPDIR`,
starts the hosts and the control plane in the background and waits until they
serve. It prints the control plane's socket path on stderr and the run directory on
stdout. A build that fails prints its log and the evidence directory, and a
host or control plane that exits before it serves prints its log.
Each launch is a new run: runs never share a directory, a host's or the
control plane's socket, machines' SSH ports, or evidence: each host takes its
machines' ports from a slot of test ports its process claims. A smolvm
machine's port is free while it is stopped, so a program outside the run can
still take it, and the start then answers `Capacity` naming the port, as it
should.

The fleet is a runtime, `smolvm` by default, with `hosts` of it, 1 by default:
`launch.sh smolvm 8192 2`. Or it is `runtime:count` entries, comma-separated,
with no `hosts` argument: `launch.sh fixed:1,smolvm:1`. Hosts start in the
fleet's order and are named `<runtime>-<n>`, numbered per runtime: `fixed-1`,
`smolvm-1`. Each fakes its runtime with that runtime's traits:

- `CLANKERBOX_FAKE_SHARED=1` on `launch.sh` and `fault.sh start-host` shares `runtimes/archives` among fake smolvm and Tart hosts. It models placement and pins, not the real transport or cache.
- `smolvm` and `tart`; a start of a smolvm machine whose port another
  program on this machine listens on fails `Capacity`, as a smolvm host's does;
- `fixed`, which stands for no provider: machines that stop unasked and carry the host's
  mark, so that at each recheck the host deletes what it marked whose instance
  the control plane retired and no step it holds names. Its base is `ubuntu`;
- `boat` runs the real adapter over a fake API,
  `fake-boat.ts`, that runs as its own process so it outlives a host
  `fault.sh` kills, shared by every host of that runtime in the run. Its base
  is `ubuntu`, and it takes no budget. Each
  sandbox's SSH is a relay the fake opens, and the host's `ssh` runs the command
  on this machine once the fake admits its key, host key alias and `--`. The
  fake offers boat's `small`, `default` and `large` machine types;
  `CLANKERBOX_FAKE_BOAT_WARM_SECONDS` sets how long a stopped sandbox stays warm,
  so a start within it spends no start, which the fake keeps for minutes
  otherwise.

A host runs `apps/host/tests/<runtime>/serve.ts` where its runtime has one, and
`apps/host/tests/serve.ts` otherwise.

Each serve program reads its settings from the environment `launch.sh` and
`fault.sh start-host` run it in.

The budget applies to each `smolvm` host, and other runtimes ignore it. The
control plane lists its hosts as it finds them in `hosts/`, not in the fleet's
order. A host
is draining while `hosts/<id>.draining` exists. The control plane checks for
the file at each placement and each `hosts` read.

While it serves, the run directory holds `runtime` (the first host's runtime,
whose base the recipes name), `server.ready` and `server.url` (the control
plane's socket path), `server.pid`, `hosts/<id>.url`, `hosts/<id>.pid` and
`hosts/<id>.runtime`, `home` (the path of the scratch HOME), `recipes/`,
`server-state`, `runtimes/<id>` (what a fake runtime keeps on disk, which
outlives its host as a real runtime's does) and `evidence/`.
`evidence/` holds:

| File                | What                                                                  |
| ------------------- | --------------------------------------------------------------------- |
| `sources`           | the git tree of the sources built, for the report                     |
| `build.log`         | the build's output                                                    |
| `server.log`        | the control plane's log, warnings included                            |
| `host-<id>.log`     | that host's log                                                       |
| `runtime-calls.txt` | one line per runtime call as it happens, such as `stop <id>`; `find <name>` each time the host searches its runtime for a machine whose handle it wasn't given; and on `tart`, whose fake is relayed as Tart is, `relay <name>` each time a relay opens |
| `transcript.txt`    | each `cb.sh` command as a JSON argv, its output and `[exit N]`, and each fault |
| `boat-calls.txt` | on `boat`, one line per call the fake API answers, `METHOD /path STATUS` with no body, and `dropped` where `drop-answer` lost the answer |
| `boat-requests.jsonl` | on `boat`, the same calls, each with its JSON body, so a proof can show what reached the provider and what didn't |
| `boat-api.log` | the fake API's own log                                         |

The control plane's authorized keys are `server-keys.pub`, read at each start.
It holds the test operator key and is kept across restarts: append a key, then
`fault.sh <run> kill-server` and `start-server`, to rotate them. The HOME's
config names no keys.

Use the ID printed by `create`. The base is `macos` on tart and `ubuntu` on
every other runtime. The recheck runs every 2 seconds. The optional budget is
the RAM in MiB that a smolvm host refuses to pass.

The server writes two snapshot recipes for the first runtime's base.
`cb snapshot build "$RUN/recipes/web.yaml"` runs the setup in
`$RUN/recipes/web`, which writes `$RUN/recipe-ran`.
`$RUN/recipes/slow` touches `$RUN/setup-began` and waits for
`fault.sh <run> setup-go`, so a build can be caught mid-setup. Creating a
machine from either snapshot runs no setup.

## Doctor

`$S/cb.sh "$RUN" hosts --json` is the one check to run first, and again when
anything looks off. It's healthy with exit 0 and each host `up`, with
`runtimeVersion` `fake` on a fake runtime, and its adapter's API version on
`boat`. Exit 3 is `cb.sh` refusing: launch a new run.

## Drive

`cb.sh <run> <clankerbox args...>` runs the built CLI as the run's user, with
`CLANKERBOX_SSH_CONFIG=true`. It passes on the CLI's stdout and stderr and its
exit code, and appends both streams to `evidence/transcript.txt`.

It refuses, with exit 3, when the sources' tree differs from the one the run
built, as after an edit, a new file or a deletion. Test files don't count. Then
launch a new run. A control plane that is down answers `Unavailable`, exit 1.

- Flags go before `--`, and the guest's argv after it.
- Assert on `--json`: the result, or `{"error":{"tag":...,"retryable":...}}`
  with exit 1. Check tags and fields, not wording.
- `--no-wait` prints the operation ID. For a machine change, use
  `operation get "$op" --json` to read `machine.id` and `machine.phase`.
  If you lost the reply, use `operation lookup "$request" --json` with the
  request ID from stderr or supplied with `--request-id`.
- Under the fake, setup scripts run **on this machine**, as you, with
  `CLANKERBOX_ROOT` as the guest's root and your own `HOME`. Only touch paths
  under `$CLANKERBOX_ROOT`.
- The host prepares the base before a setup, as on a real host (README's setup
  section), and runs the setup through the fake's `sudo` as `admin`, with
  `HOME` at `$CLANKERBOX_ROOT/home/admin`. Start one from
  `$RUN/recipes/web/setup.sh`.

## Faults

`fault.sh <run> kill-server` sends `KILL` to the control plane and
`fault.sh <run> start-server` starts it again with the same socket path and state.
`fault.sh <run> kill-host <id>` kills a host, `fault.sh <run> stop-host <id>`
stops it with `TERM`, as its unit's stop does, and `fault.sh <run> start-host <id>`
starts either again at the same address under a new `boot`. `stop-host` waits for
the host to exit. A `boat` host exits only once each step in
flight has ended, which a rented step bounds at 10 minutes.
`fault.sh <run> freeze-host <id>` sends `STOP` to a host, so every call to it
times out while it keeps its machines and steps, and `fault.sh <run> thaw-host
<id>` sends `CONT`.
`fault.sh <run> drift <id> <machine>` has a fixed or boat host's fake stop that
running machine on its own, as `drift <machine>` in `runtime-calls.txt` on
fixed; the next recheck that reads it finds it stopped, and the row rests
`failed`, `unasked` `stopped`, until a `start`. Nothing is started again, so
`runtime-calls.txt` shows no `start <machine>` until one is asked.
`fault.sh <run> land-late <id>` has the host's fake fail its next make and
make the machine anyway 5 seconds later, as `landed <machine>` on fixed. The
failed make's undo searches for the machine well within that and finds nothing,
so the row rests undone with its instance retired, and the host's sweep deletes
the machine at the first recheck after it lands, logging `sweep: deleted machine <instance> (<handle>), which landed at fixed after its delete` in
`host-<id>.log`, and `delete <instance>` in `runtime-calls.txt` on fixed.
`fault.sh <run> quota <id> on|off` has the host's fake refuse every make for
want of room until it is off, which a create reads as `Capacity`.
`fault.sh <run> drop-answer <id> make|delete` has the host's fake do its next
make or delete and lose the answer, so the host finds or retries it.
`fault.sh <run> setup-go` lets the `slow` recipe's setup finish. Each is written
to the transcript.

`drift`, `land-late`, `quota` and `drop-answer` ask the host itself: `fault.sh` writes
the fault to `hosts/<id>.fault`, sends the host `USR2`, and waits up to 10
seconds for its answer, `hosts/<id>.fault.ok` or `hosts/<id>.fault.refused`. The
host logs the answer as a `fault:` line in `host-<id>.log`, with its time, and
`fault.sh` writes it to the transcript. A refusal also goes to stderr, with exit
1: `smolvm` and `tart`, whose fakes keep their machines running, refuse
`drift`, as does any host with no running machine of that name. A host whose fake marks nothing refuses `land-late`, since nothing would
sweep what landed. A fake runtime's host started with `CLANKERBOX_FAKE_FAIL_FIND` set to
names, comma-separated, as by `start-host`, fails each search
for a machine of those names, as smolvm does when its database is locked.

What a kill catches decides the outcome:

| When the control plane dies                 | Where it must end                                       |
| ------------------------------------------- | ------------------------------------------------------- |
| A create's make, before or after it reached the host | The restart sends it, or finds it by ID, and the machine is `settled` |
| A snapshot build, during setup | The host can finish a step it accepted. Never run setup twice. A failed replacement leaves the previous snapshot usable. |

For the second, launch with `launch.sh smolvm 4096`. Run Doctor first. Then:

```sh
op=$(cb snapshot build "$RUN/recipes/slow.yaml" --request-id first --no-wait)
for try in $(seq 20); do
  if [ -e "$RUN/setup-began" ] && cb operation get "$op" --json | grep -q '"step":"setup"'; then
    break
  fi
  sleep 0.5
done
cb operation get "$op" --json | grep '"step":"setup"' || exit 1
[ "$(cb snapshot build "$RUN/recipes/slow.yaml" --request-id second --no-wait)" = "$op" ] || exit 1
"$S/fault.sh" "$RUN" kill-server
"$S/fault.sh" "$RUN" setup-go
"$S/fault.sh" "$RUN" start-server
cb operation lookup first --json
cb operation lookup second --json
cb operation follow "$op" --json
```

Both requests must identify one operation, even with no room for another builder.
The host reports setup progress on its next poll. Check for one make, save and
builder deletion in the runtime calls. Check `operation get` again for
`cleanupPending: false`. The served tests in `apps/server/tests/snapshots.test.ts`
count setup executions and cut an acceptance reply. `apps/server/tests/crash.test.ts`
also interrupts publication and cleanup.

## Evidence

A proof is the transcript of your commands, plus:

- **a second read through the CLI**: `get --json` after a mutation,
  `snapshot get web --json` after a build;
- **the runtime's side**: `evidence/runtime-calls.txt`;
- **errors by tag** in `--json`.

Drive only the CLI, plus `fault.sh`. Don't call a host's routes or read the
database. Failures in the runtime itself belong in `apps/host/tests/`. Report the
evidence directory and its `sources` with the result.

## Cleanup

`cleanup.sh <run>` stops the control plane, the hosts and any fake provider API
this run started, and only while each PID still runs `serve.ts` for this run. It deletes nothing
itself. A stopped host removes its scratch directory under `$TMPDIR`, and a host
killed with `fault.sh` leaves it behind. Run it after every run, failed ones
included, and never kill by process name. Delete the run directory once you have
reported the evidence.

## What this does not prove

The fake stands in for the VM, so this proves none of:

- a VM's boot or stop under smolvm or Tart;
- Boxd's hosted behavior, including whether a disconnect ends guest work;
- what boat's real API answers, which only its live suite under
  `apps/host/tests/live/` shows, on the operator's account;
- what a real host copies from a stopped builder;
- setup and preparation in a real guest;
- `ssh` and `ssh-proxy` (see the index);
- what a restarted host keeps of its VMs: on `smolvm`, `tart` and `fixed`,
  `start-host` starts a new fake with no machines, so each of its machines reads
  `missing`, where a real runtime keeps its VMs. Snapshots survive in
  `runtimes/<id>`, so a new machine can still use a published snapshot.
  On `boat` the fake API
  is its own process and outlives the host, so the restarted host finds its
  machines there and each reads as it was, such as `running`.

For paid Boxd and Boat checks, follow [Standing rules](../../../AGENTS.md#standing-rules).

Proving local VM behavior takes a Linux host with KVM and the pinned smolvm
(`bump-smolvm`), or a Mac with Tart (`bump-tart`), running
`clankerbox-host --config` behind `clankerbox-server --config`.
CI also checks smolvm builds and stop/start on KVM.
