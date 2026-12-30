# What to drive, and what CI already proves

CI runs the CLI against a real control plane over real hosts on the fake runtime
in `apps/cli/tests/stack.test.ts`. Launch a fresh run as in the skill. Use the
generated machine ID, not the snapshot name, for every machine command.

## Two independent machines

```sh
cb() { "$S/cb.sh" "$RUN" "$@"; }
create() { cb create --snapshot web --cpu 2 --memory-mib 4096 --disk-gib 80 "$@"; }

cb snapshot build "$RUN/recipes/web.yaml"
cb snapshot get web --json
cat "$RUN/recipe-ran"
id=$(create --label app=web)
cb get "$id" --json
cb exec "$id" -- sh -c 'echo private > "$CLANKERBOX_ROOT/marker"'
cb stop "$id"
other=$(create)
cb exec "$other" -- sh -c 'test ! -e "$CLANKERBOX_ROOT/marker"'
op=$(cb snapshot build "$RUN/recipes/web.yaml" --no-wait)
cb operation follow "$op" --json
cb snapshot list --json
cb snapshot delete web
cb start "$id"
cb exec "$id" -- sh -c 'cat "$CLANKERBOX_ROOT/marker"'
```

The recipe prints `web-recipe` through the first `cat`. The machine has a
snapshot origin. The other machine sees no marker. The operation
reports publication under the same name. The first machine still prints
`private` after the rebuild, deletion and restart.

## Related checks

Use the commands above up to the point each check needs. For a fresh run, build
`web` before using `create`. The recipes choose the first runtime's base.

| Feature | Drive it here | Check |
| --- | --- | --- |
| Child snapshot | Give a second YAML file the source `{type: snapshot, name: web}` instead of the base. Build it, remove `web` and create from the child. | Child's origin names `web`; the machine runs. |
| Shared builds and lost replies | Run the slow recipe twice as in [Faults](../SKILL.md#faults). | Both request IDs recover the same operation and only one builder runs. |
| Host killed mid-replacement | On a `boat` run, publish `web` with a known disk marker. Start a replacement with a blocking `beforeSnapshot`. Once it signals, run `fault.sh "$RUN" kill-host boat-1`, then `fault.sh "$RUN" start-host boat-1`. Follow the operation and create again from `web`. | The interrupted operation fails without running the script again. Verify the marker in the new clone, not just the snapshot name. |
| Before capture | Append `beforeSnapshot: {script: ./finish.sh}` to web.yaml. Have finish.sh check a marker left by the build, check a synthetic variable passed with `--env NAME`, then fail. | Failure names `beforeSnapshot`. Fix the script, build with a fresh request ID and read the finished marker on a clone. |
| Startup and diagnosis | Save marker-writing initialize/start commands and a ready check requiring a file. Create with that set. Use `cb exec` to add the file and `cb retry "$id"`; stop/start, then join with start. | Create succeeds with ready `notReady`. Retry clears it without starting again. One initialization, two starts. Check a real labelled service on smolvm with `.github/smolvm-stop-start.sh`, not just markers on the fake. |
| Selected shutdown hooks | Save a set with `cb hooks save api.yaml`, create with `--hooks api`, then edit and save the set again. Have each beforeStop append a different marker. Stop with `--env NAME`, start and inspect the file. Repeat without the flag. | First stop used the original command and supplied variable. Second used the new command and no prior value. A nonzero command doesn't veto the stop. |
| Failed replacement | Set the web build script to `exit 1` after a successful build. Build again with `--json`. | Failure names the step but includes no script output. The published snapshot stays usable. No builder in `cb machines`. |
| Machine command receipts | `op=$(cb stop "$id" --request-id pause --no-wait)`, `cb operation follow "$op"`, `cb start "$id"`, `cb operation lookup pause --json` | The same operation ID still reports success and a stopped machine. A separate `get` shows the machine running. |
| Busy machine | Freeze its host. Issue a stop with `--no-wait`, then a delete with `--json`. Thaw the host and follow the stop. | Delete returns `Busy` with the stop's operation ID. The machine rests stopped, not deleted. |
| Stop, start, delete | `cb stop "$id"` twice, `cb start "$id"`, `cb delete "$id"` | `cb get "$id" --json` shows the requested state and phase `settled`, then `NotFound` after deletion. |
| Resize and capacity | `cb resize "$id" --cpu 4 --memory-mib 8192 --disk-gib 80`, `cb capacity --json` | A running machine stops, resizes and starts. A stopped one grows in place. A shrink is refused. Stopped machines use no RAM. |
| RAM budget | `launch.sh smolvm 8192`; make a machine using all 8192 MiB, then another from the same snapshot | Second create: `Capacity`. Check the limit in `capacity --json`. |
| Placement | `launch.sh smolvm 8192 2`; fill the first host and build a new name from the same base | The next host takes the build. A clone of the first snapshot still needs the first host. |
| Interrupted download | [Run the link cut](../SKILL.md#disconnect-mid-download) | The same machine returns the complete file after the host reconnects without a restart. |
| Link loss | On a two-host run, `"$S/fault.sh" "$RUN" disconnect-host smolvm-1`, then `cb hosts --json` and `cb capacity --json`. Repeat after `"$S/fault.sh" "$RUN" reconnect-host smolvm-1`. | Only that host becomes unreachable. After redial both answer again, with the same PIDs. Try it [mid-build](../SKILL.md#faults) too. |
| Unreachable host | `fault.sh "$RUN" kill-host smolvm-2` on a two-host run | The host stops answering. A machine there reads `unknown`. |
| Missing base | Give a snapshot recipe the base name `fedora` | `NotOffered`, no builder `create` in `runtime-calls.txt` (boat: no POST to /sandboxes). |
| Mixed fleet | `launch.sh fixed:1,smolvm:1`, `cb hosts --json` | Both hosts report `up`, their runtimes and platforms. |
| Exact resources | On a fake boat run, ask for 3 CPUs. | `Unsizable`, never a different allocation. |
| Unasked stop | `fault.sh "$RUN" drift fixed-1 "$id"` on a running machine on fixed | After a recheck, `failed` with `unasked` stopped. No restart until asked. |
| Late make | On fixed, `"$S/fault.sh" "$RUN" land-late fixed-1`, then `create --json`. Take the machine ID from `error.made`. Check `cb get "$id" --json` is failed and missing and the runtime logged `find <id>` without a landing. Only then run `"$S/fault.sh" "$RUN" release-late fixed-1`. | In `runtime-calls.txt` match `landed <id> <instance>` to `delete <instance>`. Require `sweep: deleted machine <instance>` in `host-fixed-1.log`. Missing alone also passes on ordinary undo. |
| Lost delete reply | On boat, `id=$(create)`, `"$S/fault.sh" "$RUN" drop-answer boat-1 delete`, then `cb delete "$id"`. | Delete succeeds, `cb get "$id" --json` returns `NotFound`. Require `DELETE /sandboxes/<handle> 202 dropped` followed by `GET /sandboxes/<handle> 404` in `boat-calls.txt`. A lost request is not a lost reply. |
| Restart mid-create | See the skill's Faults section | See its table. |
| Exec | `printf 'a\0b' > "$RUN/input"`, then `cb exec "$id" --stdin --cwd /tmp --env TOKEN=t -- sh -c 'cat; echo "$TOKEN" >&2; exit 3' < "$RUN/input" > "$RUN/output"`. Repeat with `--json`. Then `cb stop "$id"` and `cb exec "$id" --json -- true`. | Exit 3, `cmp "$RUN/input" "$RUN/output"` succeeds and stderr prints `t`. JSON lines carry base64 stdout and stderr, then `Exited` with code 3. On a stopped machine, `WrongState`. |
| Detached commands (Node SDK only) | `(cd apps/server && CLANKERBOX_LIVE=1 CLANKERBOX_TEST_SOCKET="$RUN/server.sock" CLANKERBOX_TEST_MACHINE="$id" vp test run tests/terminal.test.ts -t 'a detached command')` | No PTY, stdin at EOF. A new connection reads both streams in one log and exit 23. |
| Read and answer a menu (Node SDK only) | As for detached commands, with `-t 'a menu is read'`. | The screen while it waits, the arrow key in application mode, then the log as text with exit 5. |
| Shared terminals | `term=$(cb terminal run "$id" -- sh -c 'read line; echo "$line"; exit 17')`, `cb terminal inspect "$id" "$term"`, `cb terminal send "$id" "$term" "$(printf 'done\r')"`, then `cb terminal follow "$id" "$term" --timeout-ms 5000`. | Follow exits 0. Its JSON has `exit.code` 17 and a base64 PTY tail. Repeat with `--max-bytes 1`: the gap counts skipped bytes. |
| Command hold | Repeat the shared terminal run with `--keep-awake` before `--`. Kill and restart the control plane. Try `cb stop "$id" --json`, then send the line and follow. | Stop refuses with `Held` without a viewer. After exit, a fresh stop succeeds once the guest confirms the process ended. |
| Files | `remote=$(cb exec "$id" -- sh -ec 'echo "$CLANKERBOX_ROOT/report"')`, `printf 'a\0b' > "$RUN/input"`, `cb file upload "$id" "$RUN/input" "$remote"`, then `cb file download "$id" "$remote" "$RUN/output"`. Try `cb file download "$id" "$remote.missing" "$RUN/output"` too. | The missing source fails. `cmp "$RUN/input" "$RUN/output"` still succeeds. |
| Machine labels | `cb machines --label app=web`, then `--label app=api` | The first list includes the tagged machine. The second omits it. |

## Change the live fleet

Start with `RUN=$("$S/launch.sh" smolvm 8192 2)`. Run Doctor.
Use the built server CLI with this run's config. It writes the membership
file, which the running server reads on its next refresh. Repeat each
`cb hosts --json` until the change appears before moving on.

```sh
operator() { node apps/server/dist/clankerbox-server.mjs host "$@" --config "$RUN/server.json"; }
operator drain smolvm-1
cb hosts --json
operator reorder smolvm-2 smolvm-1
cb hosts --json
operator resume smolvm-1
cb hosts --json
```

Expect `draining`, then the reversed order, then both hosts `up` in that
order. Build `web` and create a machine. Revoke its host with
`operator revoke smolvm-2`. While it owns work the host stays visible as
`unreachable`; the other host stays up. Restore the original binding with
`operator restore smolvm-2 "$(cat "$RUN/hosts/smolvm-2.verifier")"`.
Wait for `draining` and confirm the same machine still answers.

For the same check on a real disk, CI runs `.github/smolvm-stop-start.sh`
under KVM. It starts the service from the saved identity before approval.
Check that the original machine answers with its own ID and private edit
after revocation and restoration.

## Mac behind NAT

**Pending access.** Only with permission, use a disposable Apple Silicon Mac
and a dedicated test control plane behind the intended HTTPS ingress. Keep
all other hosts out: clients can't pick a host. Keep control-plane access
from another network so you can observe the outage.

1. [Join the Mac](../../../../README.md#mac-with-tart) without opening an
   inbound port. Approve locally on the control plane. Check the exact ID,
   runtime and base on the same `up` entry.
2. Build a unique snapshot from `macos` with at least 130 GiB, create a
   machine and upload a large random file. Start a download to stdout. After
   receiving a prefix, disconnect only the Mac's uplink while bytes are
   still arriving. Require exit 1 and a partial file, the host unreachable
   and the machine unknown.
3. Restore the uplink, not the processes. Require the same host back up.
   Download again by the same machine ID and compare bytes. Stop and start
   the machine and repeat the comparison.
4. Revoke that host. Require an unreachable entry, unknown machine and a
   refused new session. Restore the same verifier, check the file while
   draining, then resume. Delete the machine and snapshot, verify removal,
   stop the agent, revoke the test host and retire the test control plane.

## Renewable hold and idle-stop

Launch a fresh run with `RUN=$(CLANKERBOX_FAKE_SHORT_IDLE=1 "$S/launch.sh" fixed)`.
Run Doctor, build web and make one machine as above. Write the marker and stop it.
Use the built CLI directly for long-running commands: `cb.sh` buffers their
output until exit. Keep their output with the evidence.

```sh
cli() { HOME=$(cat "$RUN/home") env -u XDG_CONFIG_HOME node apps/cli/dist/clankerbox.mjs "$@"; }
cli hold "$id" --json --request-id wake
```

Wait for running and settled. In another shell with the same run and ID,
`cb stop "$id" --json` must return `Held`. Repeat with a fresh request after
the initial 180-second lease: another `Held` proves renewal. Press Ctrl-C in
the first shell (exit 130). Don't issue another stop.

Poll `cb get "$id" --json` for stopped and settled within 35 seconds, well
before the renewed lease expires. Match `stopping idle machine <id>: operation <op>`
in `server.log` to `cb operation get "$op" --json`. Restart and read the marker.
See `apps/cli/tests/stack.test.ts` for Ctrl-C and the separate terminal
command hold in `.github/smolvm-stop-start.sh` for idle-stop under KVM.

## Forward a guest port

Use the foreground `cli` helper above to see the chosen port.

```sh
cli exec "$id" -- "$(command -v node)" -e 'const server = require("node:http").createServer((_, res) => res.end("ok")); server.listen(0, "127.0.0.1", () => console.log(server.address().port))' &
```

Pass the printed guest port to `cli forward "$id" PORT` in the foreground.
Run `curl http://ADDRESS/` against the address it prints and expect `ok`.
Ctrl-C ends the forward, not the service. Stop the machine to end the exec.
For WebSocket checks, use a browser with a fresh profile and no fleet credentials.
The fake shares the host’s network; only a real VM proves isolation.

## Publish a guest port

Use a fresh run. Reserve a loopback TLS port and TCP range outside the
OS ephemeral range. The helper needs jq and OpenSSL with `-addext`. It restarts
the plane with a one-day wildcard certificate. Keep its key inside the run;
never install the certificate system-wide.

```sh
"$S/publishing.sh" "$RUN" 18443 20000 20001
cb hosts --json
```

Wait for the host to come back up. Start the [HTTP service above](#forward-a-guest-port)
and set `PORT` to the port it prints. Only publish synthetic services: any
local user can reach them without a fleet credential.

```sh
address=$(cb publish "$id" "$PORT" --tcp)
url=$(cb publish "$id" "$PORT" --http)
cb endpoints "$id" --json
curl --noproxy '*' "http://$address/"
curl --noproxy '*' --cacert "$RUN/guest.crt" --connect-to :443:127.0.0.1:18443 "$url"
cb unpublish "$(cb endpoints "$id" --json | jq -er '.endpoints[] | select(.mode=="http").endpointId')"
```

Expect `ok` from both. Repeat both curls after removal: only HTTPS fails.
For SSH use a disposable server with a pinned host key.
In a fresh browser profile trust only the test certificate for this run and
map `*.guest.test:443` to the TLS listener. Check two pages on different
guest ports and a WebSocket echo on each. Withdrawing one must close its
connection without interrupting the other.

Only [.github/smolvm-stop-start.sh](../../../../.github/smolvm-stop-start.sh)
tests two real guests on the same port. The isolated CI runner reserves
loopback TCP ports 20000–20001 for that check.
