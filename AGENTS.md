<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs (`describe`, `it`/`test`, `expect`, `vi`, hooks) from `vite-plus/test`, not from `vitest` or `@jest/globals`. A single `vite-plus` install provides them; `vp test` resolves its bundled Vitest 5 even if `vitest` is not in `package.json`, so run `tsc` and `vp lint` to catch leftover `vitest` imports that npm hoisting masks.

- Keep test configuration in the `test` block of `vite.config.ts` and remove `vitest.config.*` — Vitest loads `vitest.config.*` before `vite.config.ts` and ignores `test` settings in `vite.config.ts` while it exists.
- Custom matchers (`expect.extend`): declare methods directly on `interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>` inside `declare module 'vite-plus/test'` with `import 'vite-plus/test'`. Keeping `declare module 'vitest'` requires a direct `vitest` dependency pinned to Vite+'s exact bundled version. Return `R` for synchronous matchers and `Promise<void>` for asynchronous matchers. Avoid legacy `Assertion<T>` declarations that return the received type, `unknown` or `any`. Keep generic defaults identical or `tsc` reports `TS2428`.
- Register jest-dom matchers with `import '@testing-library/jest-dom/vitest'` in a file listed in `test.setupFiles` or in each test file that uses them. The root entry targets Jest. For type checking, include the TypeScript setup file in `tsconfig.json` or add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. The `types` entry loads declarations only. With jest-dom `<8` or `TS2428`/`TS2320` in `node_modules` `.d.ts` files, set `skipLibCheck: true` and verify matcher types in `.ts` files with `@ts-expect-error` probes. For global test types without a direct `vitest` dependency, use `"vite-plus/test/globals"` in `tsconfig.json` `types` instead of `"vitest/globals"`.
- Migrating from Jest? Follow `node_modules/vite-plus/docs/guide/migrate-jest.md`: `vp migrate` does not convert Jest tests or config. Move `jest.config.*` into `test` in `vite.config.ts` (merge `setupFiles` + `setupFilesAfterEnv` into `test.setupFiles`), convert `jest.*` to `vi` from `vite-plus/test`, rewrite `moduleNameMapper` aliases/extension regexes (anchor with `^.*` and absolute paths), remove `'jest'` from `tsconfig` `types`, and uninstall `jest`, `ts-jest`/`babel-jest`, `@types/jest`, and `jest-environment-*`.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# clankerbox: boundaries and house style

You maintain this repository for the long term, and its design is up to you. Where these files say "the owner", they mean Gjermund Garaba, the person whose calls "Questions for the owner" lists.

In docs, skills, this file and issue text, write only what the code can't show, such as a decision, a constraint or its reason: a copy drifts from the code and the next agent trusts the copy.

Code carries as few comments as possible. A reason goes into a name, a type, a test or a lint rule first. A comment stays only for what none of those can hold: a quirk of a dependency, platform or protocol we can't change, a formatter ignore, a doc comment on the API a published package offers other projects, never on an `export` that only this repository's own code imports, a license header, the version tag after a pinned commit SHA, or a link to the issue or RFC behind a constraint. The `no-comments` skill applies this rule.

Tests are as few as possible too. A test stays only when it is the one check that fails on a regression a caller or user would notice and that types, lint rules and the other tests miss. Test each behavior once, through the most outward interface that still shows what broke. Write no test for an unlikely corner case that breaches no hard boundary (see the `architecture` skill), for what a type, a schema or a dependency already guarantees, or for call order, mock interactions or incidental wording. The `deslop` skill applies this rule to tests.

What earns a test: the rules below that the design relies on, deletes and other destructive steps, recovery after a crash or restart, what we parse of a provider's or a user's format, and anything an attacker could reach. Before adding a case, extend the one that already drives that behaviour; a new case that repeats another's setup for one more assertion is a twin. Test at one layer: a behaviour shown through the served stack needs no copy of itself in a unit test, and the reverse. A bug fix comes with the one test that fails without the fix. Wait on the test clock, not on real time, unless the behaviour is a real process's or socket's timing.

The owner's design preferences are in [`.agents/principles.md`](.agents/principles.md). Write every change to them and the `architecture` skill from the first line, with no slop and no comment the comment rule above doesn't keep: the reviews that follow check the change, they don't clean it up. What passes between agents is in [`.agents/handoff.md`](.agents/handoff.md).

## Verification

`vp install` installs the toolchain and dependencies.

- `vp check` runs formatting, lint and type checks.
- `vp run test` runs every package's tests.
- `vp run ready` runs both and builds every package.

Run `vp run ready` before handing off changes. Check a change by hand with the `verify-clankerbox` skill. clankerbox has no deployed service of its own, as operators deploy the published programs, so it has no live-check skill. The `create-verification-skill` skill writes a verification skill when the project has none, and `maintain-verification-skill` keeps it true to the app.

A PR's screenshots and recordings upload with the classic token in `$GH_ATTACH_TOKEN`, as `landing-a-change` says.

## Questions for the owner

Adding, removing or changing what the product does for the people who use it, including its limits and safeguards, beyond what the requester asked for, is Gjermund's call, even when you have a clear recommendation, and whether the idea came from you, your spec or a review finding. Leave it out and ask. What a simpler design does in an unlikely corner case is not such a call (principle 3 in `.agents/principles.md`).

Ask Gjermund as the `asking-the-owner` skill says.

## Reviewers

An agent started to review a spec or a change follows [`.agents/reviewers.md`](.agents/reviewers.md).

## Rules the design relies on

These are the project's own hard boundaries: reasons to keep handling for a corner case, and the critical parts where a change adds no complexity. Each rule says what it protects and why, in a sentence or two, and goes when it no longer holds.

- **The auth guards refuse every known weakening.** A control plane or host that lets an unauthenticated caller through hands it every machine, so each weakening in `tools/weakenings.ts` stays refused.
- **A machine request's answer is true under any interleaving.** A crash, restart, partition or late delivery must never make the control plane report a machine state it doesn't have, so the charts, the store's write and the operations stay as `verify-machine-answers` checks them.
- **A delete answers for its instance for good.** A deleted instance that comes back keeps billing and holds a user's data, so it is deleted again and never made again.
- **Nothing ambiguous is run twice.** A make or step whose answer was lost may have run, so it is found by ID, never sent as new, and a create moves to the next host only on an answer that says it didn't run.
- **Build scripts and caller environment values are never stored or logged.** They may carry secrets.

## Standing rules

Go-aheads and limits people set for agents in this project, such as a release that needs no go-ahead or who reviews what. Each is in the words of the person who set it, with who and when, and wins over the skills. When a person sets one, record it here and update any affected skills in `.agents/skills/` in the same PR.

- Gjermund Garaba, 2026-12-18, on paid checks with disposable small Boat VMs in
  `dev`, without environment secrets or snapshots: “no need to ask. run however
  many you want.” Delete each test VM and verify removal. This does not cover
  existing machines.
- Gjermund Garaba, 2026-12-18, on paid Boxd checks in the private dev
  organization: “Yes, and dont ask for this again, you can use paid boxes
  without asking going forward.” Use disposable test VMs. Check privacy before
  creating any, change no account settings, leave existing machines untouched,
  and delete each test VM and verify removal.
- [Gjermund Garaba, 2026-12-19](https://cosmos-bot-web.fly.dev/chat/1958), for
  ClankerBox LOO-1058 through LOO-1062: “Just keep going and merge to clankerbox on
  Your own. I want to complete everything we can. In clankerbox and you don’t need to include me for that”.
  Decide within scope, build and merge without waiting for him. Keep independent
  reviews, checks and branch protections. This grants no release, deployment,
  Cosmos Bot change or new access to paid resources, credentials or accounts.
- [Gjermund Garaba, 2026-12-19](https://cosmos-bot-web.fly.dev/chat/1958),
  for ClankerBox’s Correctness and simplification milestone only. Asked:
  “Can I use the same approval arrangement as last time for this milestone?
  I recommend letting me choose the designs and merge reviewed, green ClankerBox PRs.
  The previous delegation only covered the last five tickets. This won’t include
  a release, deployment, new paid access or Cosmos Bot integration.”
  He answered “Yes, decide and merge green PRs”. Keep independent reviews,
  checks and branch protections.
- [Gjermund Garaba, 2026-12-20](https://cosmos-bot-web.fly.dev/chat/1958),
  for ClankerBox’s Host self-registration and connectivity milestone only. Asked:
  “Use the same arrangement as last time for this milestone? I recommend letting me
  decide the technical details and merge independently reviewed, green ClankerBox
  PRs. I’ll bring back any product changes beyond the plan. This doesn’t cover a
  release, deployment, Cosmos Bot changes, or access to your Mac or paid providers.”
  He answered “Yes, decide and merge green PRs”. Keep independent reviews,
  checks and branch protections.

## Enforced rules

Each rule below came from review findings that repeated across PRs. Add a row when a correction repeats, following the `correct` skill, enforce it with a type, a lint rule or a test where one can, and drop the row once the mistake can't happen. This repository takes no inline lint exceptions (see Lint and format), so a rule a line can't meet changes the rule instead.

| Rule | Enforced by |
| --- | --- |
| Only an assertion failure in the named test counts against an auth weakening. | `tools/weakenings.ts` checks Vitest’s failure diagnostic as well as the runner exit. |
| A subprocess flag cannot keep a removed CLI flag documented. | `.github/stale-doc-names.ts` tracks declarations separately. |
| A preview stays read-only even with live tests enabled or a release tag selected. | `.github/boat-inventory.ts` and `.github/test-npm.sh` exercise the conflicting inputs offline. |
| A missing Tart VM or a successful delete is not proof that its disk is gone. | `apps/host/tests/platform/tart/{tart,archives}.test.ts` check the instance directory. |
| A loop, host step or relay must not inherit the initiating request’s context. Clearing log fields still retains bodies and credentials. | `apps/server/tests/driver.test.ts`, `apps/server/tests/composition/connections.test.ts` and `apps/host/tests/composition/routes.test.ts` check the running fiber. |
| Listing snapshots must not read each disk again. | `apps/server/tests/snapshots.test.ts` checks which rows SQLite returns when listing. |
| Refresh only the machines a list observed. | `apps/server/tests/machines.test.ts` counts the unrelated rows SQLite returns to a filtered list. |
| Overlapping status and capacity requests share the runtime's limit for VM reads, including discovery. Waiting for a turn counts against the read deadline. | `apps/host/tests/platform/smolvm/smolvm.test.ts` stalls both batches and checks the number started, the elapsed time and a later read. |
| A recheck probes each host once, even when unreachable. Bound concurrent fallback probes when every machine wakes at once. | `apps/server/tests/fleet.test.ts` measures requests during an outage through the fallback interval. |

## Boundaries

One app per program: `clankerbox`, `clankerbox-server` and `clankerbox-host`
publish from `apps/`, at the SDK's version. The CLI imports the SDK; the server
and the host import the SDK, the host contract (`packages/host-contract`) and
the guarded connection between them (`packages/serving`), and the server never
imports the host, which it reaches only through the host API;
the SDK imports none of them. A client never reaches a host's API: it knows
one control plane endpoint, and hosts only as the operator's views `hosts` and `capacity`. Each
package's `package.json` dependencies hold that boundary, since pnpm resolves
nothing else. Its dev dependencies resolve in `src` as well, so the lint fence
keeps an app's `src` off the apps its tests take. Tests are the one place apps
meet: the server's take the host's `./testing` and the CLI's the server's, each
as a dev dependency. None of the `./testing` exports is published.

Code is grouped by domain, not by mechanism. In the server and the host, domain
files sit flat in `src/`, adapters in `platform/` and the entry's assembly in
`composition/`; a domain file never imports `platform/` or `composition/`.
Tests mirror `src/` under each package's `tests/`; suites over a served control
plane (`apps/server/tests`) or the whole CLI span domains on purpose.

Layers are chosen only at an entry: each app's `main.ts` and the SDK's
`node.ts`. Tests pass their own.

## Tests

- Let the OS choose test ports at bind time. Test files run together; a port
  checked free before a bind can be taken by another test.
- Each runtime passes `apps/host/tests/runtime-contract.ts` over its own fake
  provider.
- For Boat checks in `apps/host`, load `BOAT_API_KEY` for that command alone,
  never with `set -x`. Set `BOAT_ENVIRONMENT` for a key limited to one environment.
  - After a killed run, preview the sweep without changing the account or its
    ledgers: `CLANKERBOX_LIVE=1 CLANKERBOX_LIVE_LIST_ONLY=1 vp test run tests/live/boat.test.ts`.
    This needs no base snapshot. Use a checkout with the inventory fix.
  - The full Boat suite spends money, sweeps old runs, resizes to default
    and large, and saves snapshots. The small-VM allowance above does not
    cover it. Only with separate permission and `BOAT_BASE` set to a dedicated
    saved snapshot’s `name@snapshotId`, run
    `CLANKERBOX_LIVE=1 vp test run tests/live/boat.test.ts`.
    `vp run test:live` can also start other configured runtimes.
- `tests/live/smolvm.test.ts` drives the real smolvm runtime, as root, with
  `CLANKERBOX_LIVE=1` and `SMOLVM_PREFIX` naming an install that carries no
  POSIX ACL. CI runs it under nested KVM, followed by
  `.github/smolvm-stop-start.sh`, which checks independent disks after snapshot
  deletion and restart through the built host, control plane and CLI.
  The three rounds of
  `.github/smolvm-concurrent-first-starts.sh` need a separate installation
  because each round removes the expanded templates before starting VMs.
- A fake of a provider is written from what we believe of it, so a test against
  it proves only that the code does what we believed. A signal read from a
  provider's undocumented behaviour is proven only by driving the real adapter
  against the account and replaying what it read through the real chart.

## Weakenings the auth guards must refuse

`tools/weakenings.ts` lists the regressions to guard against in management access and credential handling, each with the test that must refuse it. CI's `weakenings` job runs it; it is kept out of `vp run ready` because it runs each test file once per weakening. To run it here, from the repository root after `vp install`: `node tools/weakenings.ts .`. It copies the checkout's working tree, tracked and untracked files alike, to a temporary directory and installs it from the store, so it never writes to the checkout and a commit made beside it can't stage a weakening. In that copy it runs each named test file on the unchanged code first, then plants each weakening in turn and runs its test file. A weakening counts as refused only when that run exits 1 with the test the weakening names failing on an assertion and no file failing to load; a pass, a runner that didn't start, or any other end exits 1. A test that a new weakening passes gets a case that refuses it, and the weakening joins the list with that test's name.

## House style

- **Service and Layer in one file.** A service's `make` and `layer` live in
  its file. An adapter's live in the adapter, and the SDK's Node Layer is in
  `node.ts` so `.` loads no Node.
- **Operations are contracts.** For request and reply, the client API is one effect-actions contract,
  `packages/sdk/src/api.ts`, and the host API another,
  `packages/host-contract/src/api.ts`. The server's routes, the client's methods
  and the CLI's commands are derived from the first; `actionCommands` in
  `apps/cli/src/clankerbox.ts` fails to type-check when an action has
  no command, and each service method's errors are the contract's
  `Declared<action>`. Machine sessions need simultaneous binary traffic in both directions,
  so their upgrade sits beside the actions under the same guards. Only the SDK
  and guest interpret the streams. The two relays must be able to abort without
  waiting for a blocked peer to drain.
- **Errors carry context.** Each failure a caller can act on is its own tagged
  error with fields. The client sets `action`; `id` is the resource the error
  is about, and `made` the machine a create made or may have
  made, never set on a refusal. A file is `Invalid` with its `file`.
- **Tests are Effects** under `@effect/vitest`, on the test clock, except the
  suites that serve a host or a control plane or run scripts in real time, which
  pass `excludeTestServices: true`. Effect is run by hand only where
  `fence/no-manual-run` allows it.
- **Property and model tests** state what is right without calling the code
  under test. A chart, small enough, is checked with every event from every leaf.
- **A chart is pure and runs inside the write.** `applied` runs `transition`
  once inside the transaction of `store.advance`, so no snapshot outlives the
  write. A chart has no `invoke`, no timers and no actors, and what it needs
  from the world rides on its event. Fibers do what takes time, and tell the
  chart what they found as an event. A leaf's name is stored.
- **A machine's row is intent and progress; the VM is always read.** The row
  keeps what was asked (`desired`), its chart's leaf (`state`), and progress
  such as `prepared` and the `handle`. What the VM is doing is read from its host, never stored. A
  pending command takes the row out of rest in the write that records it, and a client
  waits by reading.
- **The wire says whether a 503 may have run.** A server site that refuses
  before it records or sends anything fails with effect-actions' built-in
  `Action.Unavailable`, which a generic client retries. One that sent the call
  on to a host and got nothing it could read fails `Unconfirmed`. Choose by what
  the code can promise at that point, never by what sounds safer: a site that
  can't tell takes `Unconfirmed`. The SDK's `Unavailable { readOnly }` is the
  client's reading of both and is declared by no action, as
  effect-actions refuses a second error of that tag.
- **A step is a whole operation on a host.** The write that enters a leaf with a
  `step` records an operation in the store with its leases, and the loop then
  sends it. The host runs it to its end whether or not the caller stays, and
  keeps its report until it is stored, so a control plane that restarts finds it
  by ID and carries on. A step acts on its row's handle, or on what the runtime
  finds of the row's instance, never on a VM by its name alone.
- **A delete answers for its instance for good.** Once a runtime's `delete`
  has answered for an instance, anything of that instance that appears later is
  deleted, and the control plane never makes that instance again. A boat
  host keeps a tombstone of each instance in its `stateDir`
  (`platform/boat/tombstones.ts`). Nothing else deletes for want of a claim, so a
  wiped or second store deletes nothing of another store's. The README's
  Leftovers at a provider says what that leaves.
- **Leases are rows.** Each operation owns its subject. A publish also shares
  the builder named by its copy, even while the copy drains. Check both in the
  write that begins the operation, so refusal writes nothing and a restart
  retains every lease.
- **A cut command is ended in its guest.** A session can disappear with the
  host, so the guest supervises ordinary commands. Build scripts and hooks belong to
  the host, which can still ask the verified guest to end them over a separate
  connection. Both use the same launcher and cleanup script. Close sessions
  and wait for cleanup before leave hooks; warn if it cannot be confirmed.
- **Build scripts and caller environment values stay in memory, on both sides.** They may carry secrets,
  so never store or log them. A builder make that loses its inputs before
  reaching its host must be undone, not sent without them.
- **Nothing ambiguous moves a create.** Only a `Capacity` failure moves a
  create to the next host.
- **Shell comments.** Lint doesn't read the recipes' shell scripts; a comment
  there states only a platform or upstream fact the script can't show.
- **A lint fence** (`tools/lint-fence`, each rule with its tests; settings in
  `oxlint.config.ts`) holds each package and folder to the imports its boundary
  allows, keeps `Date`, `Math.random` and `crypto` out of the charts
  (`fence/no-impure`), lets `apps/server/src/hosts.ts` alone call a host, and
  keeps hand-run Effect to its entries (`fence/no-manual-run`). Read
  `oxlint.config.ts` for what each folder may import.
- **A removal removes its promises.** Taking out a behaviour includes the
  README, JSDoc and skill lines that describe it: grep for the concept's
  name, such as "resume", before calling the removal done.
  CI's `.github/stale-doc-names.ts` fails a change that removes a name from the
  code while a Markdown line it left alone still cites it in backticks; a fact
  told only in words, with no name, is still yours to find.

## Effect

Before writing or reviewing Effect code, read `node_modules/effect/AGENTS.md` in the package you are changing and the examples it links under `ai-docs/`. They ship with the installed `effect`, so they match the APIs the code compiles against. For exact signatures, read that package's installed source and types in `node_modules/effect` and `node_modules/@effect/*`. For what npm does not ship, such as `MIGRATION.md`, the guides under `packages/effect/` and the tests, read `.agents/repos/effect`, a shallow clone of `Effect-TS/effect` at the installed version's tag. If it is missing, or `git -C .agents/repos/effect tag --points-at HEAD --list 'effect@*'` names another version, delete it and clone again with `git clone --depth 1 --branch effect@<version> https://github.com/Effect-TS/effect .agents/repos/effect`. Do not write Effect APIs from memory or from examples for another version.

## Lint and format

`vp check` formats, lints and type-checks the repository; `vp check --fix` applies the fixes. It reads `oxlint.config.ts` and `oxfmt.config.ts` through `vite.config.ts`. Format is Ultracite's, and skips `AGENTS.md`, whose Vite+ block `vp config` rewrites on every install. `vp install` patches Oxlint with the Effect rules through the root `prepare` script.

`oxlint.config.ts` extends the Ultracite and Effect presets. [This guide](https://github.com/gjermundgaraba/clanker-stuff/blob/8e072fb4/packages/oxlint-config/docs/preset.md#shared-exceptions) gives the reason for each preset rule it turns off or narrows for all files or all tests. Fix the code rather than add a lint exception. There are no inline `oxlint-disable` comments, and `clanker/no-prose-comments` refuses prose comments.

## Dependencies

npm dependencies move by hand through the pnpm catalog in `pnpm-workspace.yaml`; Dependabot keeps only the SHA-pinned actions in `.github/workflows` current. Registry releases wait a day (`minimumReleaseAge`), except what `minimumReleaseAgeExclude` lists (the toolchain, Effect, xstate and our own scopes), so their bumps land the day they publish.

Only the server uses `xstate`, pinned in [the catalog](pnpm-workspace.yaml). It sits on the write path. For a bump, `.agents/skills/verify-machine-answers/model/Chart.tla` is the golden file of what the model holds of a row: a chart that decides differently there changes it. The table leaves out a resize and the events the model doesn't send, as the skill's bounds say; `apps/server/tests/machine-chart.test.ts` holds those.
