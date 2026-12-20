---
name: verify-clankerbox
description: Drive the built clankerbox CLI against a real control plane and outbound hosts on fake runtimes. Use after changing a command, client, contract, route, server or host, or to cut a link or kill either process mid-step; not a test of real VMs.
---

# Verify clankerbox

The user's surface is the `clankerbox` CLI talking to a control plane over a private Unix socket.
`apps/host/tests/serve.ts` runs a real host over the tests' fake runtime.
Each host dials the control plane (`apps/server/tests/serve.ts`) through
its own private Unix proxy. The proxy can cut one link without stopping
either process. The CLI is the built `apps/cli/dist/clankerbox.mjs`, run with
`HOME` set to a scratch directory the server made. It reads its default config
path there, never yours.

`apps/cli/tests/stack.test.ts` already runs most flows this way in CI, from
source and with `--config`. This skill adds the built CLI, the default config
path, killed processes, and a place to drive the exact
change you made. [`features/README.md`](features/README.md) maps each feature to
its CI test and to the commands that drive it here.

Linux or macOS, with `vp install` done. Unlike the published host, this run
builds its guest. Install Rust with rustup for [the pinned toolchain and
targets](../../../rust-toolchain.toml), and have `shasum` and `curl` available.
The first build needs network access for uncached dependencies and Clankermux.

```sh
S=.agents/skills/verify-clankerbox/scripts
RUN=$($S/launch.sh)
cb() { "$S/cb.sh" "$RUN" "$@"; }
cb hosts --json
cb snapshot build "$RUN/recipes/web.yaml"
id=$(cb create --snapshot web --cpu 2 --memory-mib 4096 --disk-gib 80)
cb get "$id" --json
$S/cleanup.sh "$RUN"
```

To [publish a guest port](features/README.md#publish-a-guest-port), use the
loopback-only setup there. Both modes are off at launch.

## Disconnect mid-download

From the repo root, run `TMPDIR=/tmp .agents/skills/verify-clankerbox/scripts/reconnect.sh`
with Bash, jq and Perl. This launches and stops its own run. It pauses the reader
after one byte so the download can't finish before the link is cut. That command
runs outside `cb.sh` because the wrapper buffers stdout until exit. Expect a
failed download with a partial file, then an identical fresh download after
redial. The script prints the path to the evidence. [Clean up](#cleanup)
the run directory when you're done.

CI runs this on macOS with a native guest program and a fake runtime. It
doesn't test Tart or the public network. [The physical check](features/README.md#mac-behind-nat)
needs separate access.

## Launch

`launch.sh [fleet] [ram-budget-mib] [hosts]` records the source tree,
builds the Rust guest, CLI and server, then starts the control plane and
hosts in a fresh directory under `$TMPDIR`. Each fake host generates a test
credential. Launch approves each verifier in fleet order with the built
server CLI, then runs [Doctor](#doctor) until all hosts are up in that order.

Launch prints the control plane's socket path on stderr and the run directory
on stdout. On failure it stops the processes it started and prints the evidence
directory on stderr. Check the logs there before launching another run.
Runs share neither sockets nor state. Never publish the run directory:
it contains the hosts' test credentials.

The fleet is a runtime, `smolvm` by default, with `hosts` of it, 1 by default:
`launch.sh smolvm 8192 2`. Or it is `runtime:count` entries, comma-separated,
with no `hosts` argument: `launch.sh fixed:1,smolvm:1`. Hosts start in the
fleet's order and are named `<runtime>-<n>`, numbered per runtime: `fixed-1`,
`smolvm-1`. Each fakes its runtime with that runtime's traits:

- `CLANKERBOX_FAKE_SHARED=1` on `launch.sh` and `fault.sh start-host` shares `runtimes/archives` among fake smolvm and Tart hosts. It models placement and pins, not the real transport or cache.
- `smolvm` and `tart` model local disks;
- `fixed` models machines that can stop unasked. The host independently
  sweeps marked machines whose instances it has retired. Its base is `ubuntu`;
- `boat` runs the real adapter over a fake API,
  `fake-boat.ts`, that runs as its own process so it outlives a host
  `fault.sh` kills, shared by every host of that runtime in the run. Its base
  is `ubuntu`, and it takes no budget. Each
  host command runs locally once the fake admits the SSH key and host key alias. The
  fake offers boat's `small`, `default` and `large` machine types;
  `CLANKERBOX_FAKE_BOAT_WARM_SECONDS` sets how long a stopped sandbox stays warm,
  so a start within it spends no start, which the fake keeps for minutes
  otherwise.

A host runs `apps/host/tests/<runtime>/serve.ts` where its runtime has one, and
`apps/host/tests/serve.ts` otherwise.

Each serve program reads its settings from the environment `launch.sh` and
`fault.sh start-host` run it in.

The budget applies to each `smolvm` host. Other runtimes ignore it.
To change live membership, use the [operator commands](features/README.md#change-the-live-fleet)
against `$RUN/server.json`, not another server or a copy of its state.

While it serves, the run directory holds `runtime` (the first host's runtime,
whose base the recipes name), `server.ready` and `server.url` (the control
plane's socket path), `server.pid`, `hosts/<id>.pid` and `hosts/<id>.gate.pid`
(host and proxy), `hosts/<id>.runtime`, `home` (the path of the scratch HOME), `recipes/`,
`server-state`, `runtimes/<id>` (what a fake runtime keeps on disk, which
outlives its host as a real runtime's does) and `evidence/`.
`evidence/` holds:

| File                | What                                                                  |
| ------------------- | --------------------------------------------------------------------- |
| `sources`           | the git tree of the sources built, for the report                     |
| `build.log`         | the build's output                                                    |
| `server.log`        | the control plane's log, warnings included                            |
| `host-<id>.log`     | that host's log                                                       |
| `gate-<id>.log`     | that host's proxy errors                                              |
| `runtime-calls.txt` | on `smolvm`, `tart` and `fixed` only, one line per runtime call, such as `stop <id>`; `find <name>` when an operation searches for a machine without a handle, not during bulk status or capacity reads |
| `transcript.txt`    | each `cb.sh` command as a JSON argv, its output and `[exit N]`, and each fault |
| `boat-calls.txt` | on `boat`, one line per call the fake API answers, `METHOD /path STATUS` with no body, and `dropped` where `drop-answer` lost the answer |
| `boat-requests.jsonl` | on `boat`, the same calls, each with its JSON body, so a proof can show what reached the provider and what didn't |
| `boat-api.log` | the fake API's own log                                         |

Use the ID printed by `create`. The base is `macos` on tart and `ubuntu` on
every other runtime. The control plane rechecks every 2 seconds. For the [idle-stop
recipe](features/README.md#renewable-hold-and-idle-stop), set
`CLANKERBOX_FAKE_SHORT_IDLE=1` on launch or server restart to shorten the
idle interval from 30 minutes to 15 seconds. The optional budget is
the RAM in MiB that a smolvm host refuses to pass.

The server writes two snapshot recipes for the first runtime's base.
`cb snapshot build "$RUN/recipes/web.yaml"` runs
`$RUN/recipes/web/setup.sh`, which writes `$RUN/recipe-ran`.
`$RUN/recipes/slow/setup.sh` touches `$RUN/setup-began` and waits for
`fault.sh <run> setup-go`, so a build can be caught mid-script. Creating a
machine from either snapshot runs neither build script.

## Doctor

Run `"$S/cb.sh" "$RUN" hosts --json` first and whenever anything looks off.
Launch records this check in the transcript, including any early reads
while the hosts are connecting. It's healthy with exit 0 and each host `up`, with
`runtimeVersion` `fake` on a fake runtime, and its adapter's API version on
`boat`. Exit 3 is `cb.sh` refusing: launch a new run.

## Drive

`cb.sh <run> <clankerbox args...>` runs the built CLI as the run's user. It passes on stdout, stderr and the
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
- Under the fake, scripts and named hooks run **on this machine**, as you.
  Write only under `$CLANKERBOX_ROOT`, the fake guest's root. The fake
  simulates the admin account for builds, including the fake Boat SSH
  transport. Don't use it to prove privileges.
  Start with `$RUN/recipes/web/setup.sh`. Use synthetic values only: the
  transcript records CLI arguments and anything you print through exec.

## Faults

`fault.sh <run> disconnect-host <id>` stops just that proxy. It cuts the
current link and blocks retries until `fault.sh <run> reconnect-host <id>`
starts the proxy again. Check `cb hosts --json` for `unreachable`, then
`up` after reconnect. Wait for the host to redial after a reconnect or
restart: a running process alone doesn't prove the link is up.

`fault.sh <run> kill-server` sends `KILL` to the control plane and
`fault.sh <run> start-server` starts it again with the same socket path and state.
`fault.sh <run> kill-host <id>` kills a host, `fault.sh <run> stop-host <id>`
stops it with `TERM`, as its unit's stop does, and `fault.sh <run> start-host <id>`
starts it again with the same credential under a new `boot`. `stop-host` waits for
the host to exit. A `boat` host exits only once each step in
flight has ended, which a rented step bounds at 10 minutes.
`fault.sh <run> freeze-host <id>` sends `STOP` to a host, so every call to it
times out while it keeps its machines and steps, and `fault.sh <run> thaw-host
<id>` sends `CONT`.
`fault.sh <run> drift <id> <machine>` has a fixed or boat host's fake stop that
running machine on its own, as `drift <machine>` in `runtime-calls.txt` on
fixed; the next recheck that reads it finds it stopped, and the row rests
`failed`, `unasked` `stopped`, until a `start`. On fixed, expect no `start <machine>` until asked.

`fault.sh <run> land-late <id>` arms a failed make on fixed or boat.
After undo has missed the machine, use `fault.sh <run> release-late <id>`
to land it. A second arm or release before a make is refused. Restarting a
fixed host loses the pending make. Boat hosts share faults in the run's fake
API, which survives a host restart. Use one host to tell which call took a fault.
Allow for the host’s own sweep interval (100 ms on fixed, 30 seconds on Boat).
Distinguish a [sweep from ordinary undo](features/README.md#related-checks).

`fault.sh <run> quota <id> on|off` has the host's fake refuse every make for
want of room until it is off, which a create reads as `Capacity`.
`fault.sh <run> drop-answer <id> make|delete` is for boat only. The fake
API handles the next matching request, then drops the connection. The
in-memory runtimes have no provider connection to cut.
`fault.sh <run> setup-go` lets the `slow` recipe's build script finish. Each is written
to the transcript.

`drift`, `land-late`, `release-late`, `quota` and `drop-answer` signal the
process that holds the fake: `boat-api` for Boat, the host otherwise.
`fault.sh` writes `hosts/<process>.fault`, sends `USR2` and waits up to
10 seconds for a `.fault.ok` or `.fault.refused` reply. Look for `fault:` in
`boat-api.log` or `host-<id>.log` and the answer in the transcript.
A refusal also goes to stderr, with exit
1: `smolvm` and `tart`, whose fakes keep their machines running, refuse
`drift`, as does any host with no running machine of that name. A host whose fake marks nothing refuses `land-late`, since nothing would
sweep what landed. A fake runtime's host started with `CLANKERBOX_FAKE_FAIL_FIND` set to
names, comma-separated, as by `start-host`, fails each search
for a machine of those names, as smolvm does when its database is locked.

What a kill catches decides the outcome:

| When the control plane dies                 | Where it must end                                       |
| ------------------------------------------- | ------------------------------------------------------- |
| A create's make, before or after it reached the host | The restart sends it, or finds it by ID, and the machine is `settled` |
| A snapshot build, during build | The host can finish a step it accepted. Never run a script twice. A failed replacement leaves the previous snapshot usable. |

For the second, launch with `launch.sh smolvm 4096`. Run Doctor first. Then:

```sh
op=$(cb snapshot build "$RUN/recipes/slow.yaml" --request-id first --no-wait)
for try in $(seq 20); do
  if [ -e "$RUN/setup-began" ] && cb operation get "$op" --json | grep -q '"step":"build"'; then
    break
  fi
  sleep 0.5
done
cb operation get "$op" --json | grep '"step":"build"' || exit 1
[ "$(cb snapshot build "$RUN/recipes/slow.yaml" --request-id second --no-wait)" = "$op" ] || exit 1
"$S/fault.sh" "$RUN" kill-server
"$S/fault.sh" "$RUN" setup-go
"$S/fault.sh" "$RUN" start-server
cb operation lookup first --json
cb operation lookup second --json
cb operation follow "$op" --json
```

Repeat on a fresh run, replacing `kill-server` with `disconnect-host smolvm-1`
and `start-server` with `reconnect-host smolvm-1`. Confirm the host is
unreachable before `setup-go` and that neither PID changed.

Both requests must identify one operation, even with no room for another builder.
The control plane polls the original operation after the link returns. Check
`runtime-calls.txt` for one `create <builder>`, `publish <copy>` and `delete <builder>`. Check `operation get` again for
`cleanupPending: false`. The served tests in `apps/server/tests/snapshots.test.ts`
count script executions and cut an acceptance reply. `apps/server/tests/crash.test.ts`
also interrupts publication and cleanup.

## Evidence

A proof is the transcript of your commands, plus:

- **a second read through the CLI**: `get --json` after a mutation,
  `snapshot get web --json` after a build;
- **the runtime's side**: `evidence/runtime-calls.txt`, or on boat
  `evidence/boat-calls.txt` and `evidence/boat-requests.jsonl`;
- **errors by tag** in `--json`.

Drive only the CLIs and `fault.sh`. Save the server CLI commands and
results alongside the transcript. Don't call a host's routes or read
the database. Failures in the runtime itself belong in `apps/host/tests/`.
Report the evidence directory and its `sources` with the result.

## Cleanup

`cleanup.sh <run>` stops the control plane, hosts, proxies and any fake provider API
this run started, and only while each PID still runs `serve.ts` for this run. It deletes nothing
itself. A stopped host removes its scratch directory under `$TMPDIR`, and a host
killed with `fault.sh` leaves it behind. Run it after every run, failed ones
included, and never kill by process name. Delete the run directory once you have
reported the evidence.

## What this does not prove

The harness supplies test identities, not production join or local identity
checks. The fake stands in for the VM, so this proves none of:

- a VM's boot or stop under smolvm or Tart;
- Boxd's hosted behavior, including whether a disconnect ends guest work;
- what boat's real API answers, which only its live suite under
  `apps/host/tests/live/` shows, on the operator's account;
- what a real host copies from a stopped builder;
- build scripts and preparation in a real guest;
- guest loopback isolation: fake guests share the host's network;
- what a restarted host keeps of its VMs: on `smolvm`, `tart` and `fixed`,
  `start-host` starts a new fake with no machines, so each of its machines reads
  `missing`, where a real runtime keeps its VMs. Snapshots survive in
  `runtimes/<id>`, so a new machine can still use a published snapshot.
  On `boat` the fake API
  is its own process and outlives the host, so the restarted host finds its
  machines there and each reads as it was, such as `running`. Keep the same
  host ID and `runtimes/<id>/state` on restart: the Boat adapter needs the
  local reservation to trust a saved snapshot even when the API returns 200.

For paid Boxd and Boat checks, follow [Standing rules](../../../AGENTS.md#standing-rules).

Proving local VM behavior takes a Linux host with KVM and the pinned smolvm
(`bump-smolvm`), or a Mac with Tart (`bump-tart`), running
`clankerbox-host --config` behind `clankerbox-server --config`.
CI also checks smolvm builds and stop/start on KVM.
