---
name: bump-boat
description: Re-check every boat API fact clankerbox's boat host relies on, against boat's published schema and a live run on the operator's account, and fix the adapter where boat moved.
disable-model-invocation: true
---

# Bump boat

clankerbox's boat host drives boat's REST API v1 (`https://boat.dev/api/v1`)
through a hand-written client, `apps/host/src/platform/boat/api.ts`. boat
publishes no release the host pins, so a bump re-checks the facts below
whenever boat's schema or docs change, or a live run fails. Fix what broke,
report what is new and optional separately, and don't commit unless asked.

## Sources

- The schema, `https://docs.boat.dev/openapi/boat-v1.yaml`, and the docs,
  `https://docs.boat.dev/llms-full.txt`. Download each into its own empty
  folder and read it there.
- The live suite, `apps/host/tests/live/boat.test.ts`, run as AGENTS.md's
  Tests section says. Check its Standing rules for the scope of paid checks.
  The permission for disposable VMs alone does not cover saving snapshots.

## Facts the adapter pins

Each line names where the code holds it and how to check it again.

- Routes and bodies: `POST /sandboxes` with
  `Idempotency-Key`, `noEnv: true`, `monitoring: false`, `ttlSeconds: null`;
  `GET /sandboxes/{id}` answers `{sandbox}`; `GET /sandboxes?label=k=v`
  pages by `limit`, `cursor` and `pageInfo.nextCursor`, null or empty on the
  last page, and a cursor answered twice fails the list as unanswered; `POST .../resume {type?, ttlSeconds}`,
  `POST .../stop`, `DELETE /sandboxes/{id}` with `X-Ascii-Confirm-Delete:
  <id>`; `POST .../sshkey {key}` answers `hostKey`, `machineIp` and
  `sshEndpoint`; `POST /saved-snapshots {sandboxId, name}`,
  `GET /saved-snapshots?namePrefix=cbx-`, each with its `sourceSandboxId`,
  which the live suite uses to check for leftovers; that
  list takes only `name`, `namePrefix` and `org`, refuses `limit` and
  `cursor` with 400 `invalid_query`, and answers every snapshot at once,
  with no `pageInfo`;
  `GET|DELETE /saved-snapshots/{name}`; `GET /limits` with `machineTypes`
  and `starts.{minute,hour,day}`. (`api.ts`; check each path and schema in
  the YAML.)
- A create repeated under its `Idempotency-Key` answers the same sandbox and
  counts no start once that sandbox is ready. One sent while the first is
  still being made, even 150 ms later, answers 409 `idempotency_in_progress`
  with no `Retry-After`, and counts a start. The same key with another body
  answers 409 `idempotency_key_reused`. A key is at most 255 characters.
  A sandbox is listed by its labels about half a second after boat took
  its create, before the create's answer. (`boat.ts`'s `landed` looks for
  a create whose answer was lost by its labels for five seconds before it
  sends it again, three sends in all, and on `idempotency_in_progress`
  waits as long for the listing instead of sending it again; the key is
  `cbx-<host id>-<instance>`; the live suite's first finding, and the fake's
  `make`.)
- A save of a stopped sandbox deleted at once still ends `ready` and
  stays listed with the deleted sandbox's `sourceSandboxId`. Check
  `snapshots.ts` against the provider's responses. After a lost save,
  a 404 alone cannot prove that the save won't arrive. Confirm cleanup
  waits and only deletes the reserved name with matching source and,
  when known, snapshot ID. Never prune everything a builder made.
- A resume within minutes of a stop answers 200 with the same machine, host
  key and address, and counts no start; past that, or with a `type`, it
  answers 202 and counts one. A resume of a sandbox that runs answers 200,
  `status: running`, and counts no start (measured on the operator's
  account on 2026-11-14).
  A start whose answer was lost reads the sandbox until it rests and sends
  the resume again only while boat holds it stopped, three sends in all.
  (`api.ts`'s `resume`, `boat.ts`'s `start`; live suite.)
- A delete sent twice answers 202 both times; only a read answers 404.
  (`boat.ts`'s `delete` polls the read; live suite.)
- `/sshkey` answers the host key sshd serves now, after a cold start and
  after the guest's identity script re-keys; a key sent twice is written
  once. (`ssh.ts` re-pins from it when a host key is refused; live suite.)
- An exec runs over `ssh` with no terminal, so ending it ends only the local
  `ssh`: in the guest a command that writes a line a second is gone within
  5 seconds, and a silent one runs on 30 seconds after the cut, whether its
  caller went away or its host-side timeout fired (measured on the
  operator's account on 2026-11-14, with no end sent). boat's API ends only a command it started detached
  (`DELETE /sandboxes/{id}/commands/{processId}`: SIGTERM to it and all it
  started, SIGKILL after 5 s), which the adapter doesn't use: the host ends a
  cut command itself, over a second exec, as on every runtime. The fake runs
  the command in its guest, in a process group of its own that a cut leaves
  running, as boat does, until the host's end, a stop, a delete or the fake's
  end ends it, with what it left in the background; its stdio reaches the
  local `ssh` over FIFOs a cut closes, so the command's next write dies of
  SIGPIPE, as a writer did on boat. On boat the end's exec runs as root under
  `sudo`, reads every process's environment in `/proc`, and ends the cut
  command's `sudo`, shell, child and a child that ignores TERM, 6 s after a
  10 s timeout, while a command another exec runs beside it runs on. (`ssh.ts`'s
  `exec`; `exec.ts`'s `ended`; `fake-boat.ts`'s `fakeBoatSsh`,
  `guest-groups.ts`, the contract's case that ends a command whose exec is
  cut short, and the live suite's that ends one its exec's timeout cut, in
  `tests/live/cut.ts`.)
- Machine types: `small` 2 vCPUs 4 GiB, `default` 4 and 8, `large` 8 and 16,
  `xlarge` 16 and 32, with the disk the guest's block device reads: 80 GiB
  on `small` and `default`, 149 GiB on `large`. `xlarge` is the docs' 251,
  unmeasured until a plan offers it. (`traits.ts`'s `allocations`; the live
  suite's disk findings.)
- The codes `limit_reached`, `rate_limited`, `out_of_capacity` and
  `no_ready_machine` mean no room, and `machine_class_plan_required` a type
  the plan no longer offers, each of which moves a create to the next host;
  `IP_RATE_LIMIT_EXCEEDED`, `sandbox_starting`, `sandbox_stopping`,
  `save_in_progress` and `ssh_host_key_unavailable` are waited out by
  `Retry-After`, and so is a 429 with any other code or none, as the YAML
  says every 429 carries `Retry-After`. The YAML lists a refusal of a resume
  onto a type whose disk is smaller than the data, but the operator's account took
  a sandbox holding 85G of written data on `large` onto `small`, so the
  adapter maps no such refusal: one fails the resize `Internal` with boat's
  code. A `/sshkey` 503 was never provoked either: `/sshkey` answered 200
  right after a create's answer. (`http.ts`'s `noRoom`, `asksToWait` and `askedAgain`; grep the YAML for each code.)
- A second save of a name boat is still saving answers 409
  `save_in_progress` and leaves the first saving until it ends `ready`, about
  5 seconds later; a save over a ready name answers 202 `saving` while the
  name reads `ready` throughout (measured on the operator's account on
  2026-11-13 and 2026-11-14). Check that a save uses a fresh name and
  waits for `ready` and `snapshotId` before publication: boat accepted a
  create from a snapshot still saving. On a dedicated account, check
  the configured `BOAT_BASE` still resolves to its pinned ID. A create
  refers to a saved name, so the operator must never re-save it.
- A resize sends its typed resume to an archived sandbox only: once boat
  takes it, the sandbox comes back at the new type or the resize fails
  naming both types, as each resume counts a start; a lost one is read back
  and sent again at the next poll, and so is one boat refuses
  `sandbox_running_stop_first` while it reads the sandbox archived, three
  untaken sends in all, never provoked on the account. (`boat.ts`'s
  `retyped`; the fake's `loseRequest` and the resize tests.)
- The states: `ready`, `idle` and `running` run; `archived` is stopped,
  and `archiving` reads stopped, publication waiting for it to rest;
  `error`, a machine boat lost or failed to start, is unbilled, read as
  stopped, ends a stop at once, is resumed by a start, which the docs say
  recovers it and the fake models, a start that finds it still in error
  failing `Internal`, and refuses publication `WrongState` with the
  state `error`; `cancelled`, a create boat
  found no machine for, is read once and then answers 404, so a make that
  meets it answers `Capacity` and a start `Missing`, as a 404 does; a set
  `dataExpiredAt`, data boat deleted 14 days into a stop, reads missing,
  whatever the state, and a start or publication is `Missing`, as
  the YAML says a resume answers 409 `snapshot_data_expired`;
  the rest are on their way. None of `error`, `cancelled` and an expiry was
  met on the operator's account: the YAML's `Sandbox.state` and
  `dataExpiredAt` and the docs' "A sandbox is in error" say so. (`boat.ts`'s
  `heldOf`, `readAs` and `ends`, one table each run through; the fake's
  `fail`, `cancel`, `vanish`, `archiveSlowly` and `expire`, and the test of
  each goal from each state.)
- Each request is bounded by `answerWithin` in `platform/boat/http.ts`: 30
  seconds for a read, a minute for a change. A request unanswered by then is
  one whose answer was lost. A provider call runs whole, `bounded` there
  at 10 minutes. Distinguish the request to save a builder from the wait
  for the snapshot to become ready, which can take up to two hours.
