import { execFileSync } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Handle } from "@clankerbox/host-contract";
import { newId } from "@clankerbox/host-contract/traits";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import { Internal, NotFound } from "@gjermundgaraba/clankerbox-sdk";
import {
  mkdir,
  readDirectory,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { DateTime, Effect, Fiber, Option, Schema } from "effect";
import type { Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { advancing } from "../../src/chart.ts";
import { copyChart } from "../../src/copy-chart.ts";
import type { CopyRow } from "../../src/copy-chart.ts";
import { machineChart } from "../../src/machine-chart.ts";
import type { MachineRow } from "../../src/machine-chart.ts";
import {
  applicationId,
  databaseFile,
  open,
  transaction,
} from "../../src/platform/sqlite.ts";
import type {
  Begin,
  CommandHold,
  Interface,
  Operation,
  OperationOn,
  ProbeResult,
} from "../../src/store.ts";
import { copyFacts, facts, failure, freshBoot, when } from "../chart-rows.ts";
import { standard, expanded } from "../resources.ts";

const withStore = <A, E>(
  stateDir: string,
  use: (store: Interface) => Effect.Effect<A, E, Scope.Scope>,
  idleStopSeconds?: number
) =>
  Effect.flatMap(open({ stateDir, idleStopSeconds }), use).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer)
  );

const opening = (stateDir: string) =>
  Effect.flip(open({ stateDir })).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer)
  );

const stateIn = Effect.map(scratch, (dir) => path.join(dir, "state"));

const beforePublications = 0x63_62_78_84;
const beforeIdleWake = 0x63_62_78_85;

const downgrade = (stateDir: string, format: number) => {
  using db = new DatabaseSync(path.join(stateDir, databaseFile));
  db.exec(`ALTER TABLE machines DROP COLUMN idle_stopped;
    PRAGMA application_id = ${format};`);

  if (format === beforePublications) {
    db.exec("DROP TABLE publications; DROP TABLE tcp_cursor;");
  }
};

const formatOf = (stateDir: string) => {
  using db = new DatabaseSync(path.join(stateDir, databaseFile), {
    readOnly: true,
  });

  return db.prepare("PRAGMA application_id").get()?.["application_id"];
};

const row = (name: string, fields?: Partial<MachineRow>): MachineRow => ({
  ...facts({ name }),
  state: "making.due",
  ...fields,
});

const copy = (name: string, fields?: Partial<CopyRow>): CopyRow => ({
  ...copyFacts({ name, build: name }),
  state: "publishing.due",
  ...fields,
});

let nextOperation = 0;

const operation = (
  name: string,
  fields?: Partial<
    Begin<Exclude<OperationOn<"machine">, { readonly kind: "resize" }>>
  >
): Begin<OperationOn<"machine">> => {
  nextOperation += 1;

  return {
    id: `operation-${nextOperation}`,
    kind: "start",
    resource: "machine",
    name,
    host: "linux",
    boot: "boot-1",
    ...fields,
  };
};

const beginning = (store: Interface, begin: Begin) =>
  store.advance(begin.resource, begin.name, (current) => ({
    next: current,
    begin,
    finish: false,
  }));

const finishing = (store: Interface, { resource, name }: Begin) =>
  store.advance(resource, name, (current) => ({ next: current, finish: true }));

const removing = (store: Interface, name: string) =>
  store.advance("machine", name, () => ({ next: "removed", finish: true }));

const runningRead = {
  seen: "running",
  boot: freshBoot("boot"),
  id: "check",
  at: when,
  unexpectedState: failure,
} as const;

const placement = {
  builder: {},
  candidates: [{ id: "linux", draining: false, eligible: () => true }],
};

const firstRead = (id: string) =>
  ({ ...runningRead, seen: "missing", id }) as const;

const insertCopy = Effect.fnUntraced(function* (
  store: Interface,
  record: CopyRow
) {
  const { build } = record;
  const builder = { ...row(`builder-${build}`), owner: build };
  yield* store.acceptBuild(
    { requestId: build, target: build, original: build, effective: build },
    builder,
    firstRead(build),
    placement
  );
  yield* store.insertCopy(record);
  yield* removing(store, builder.name);
});

const starting = (boots: number) => (given: MachineRow) =>
  ({
    next: { ...given, state: "made.stepping.starting", boots },
    begin: operation("dev"),
    finish: false,
  }) as const;

const begun = (store: Interface, wanted: Begin<OperationOn<"machine">>) =>
  Effect.gen(function* () {
    yield* beginning(store, wanted);

    const taken = yield* store.operationOn(wanted.resource, wanted.name);

    if (Option.isNone(taken) || taken.value.id !== wanted.id) {
      return yield* Effect.die(`${wanted.id} wasn't begun`);
    }

    return taken.value;
  });

const found = (store: Interface, name: string) =>
  Effect.map(store.findMachine(name), Option.getOrThrow);

const copyOperation = (
  name: string,
  kind: OperationOn<"copy">["kind"]
): Begin<OperationOn<"copy">> => ({
  ...operation(name),
  resource: "copy",
  kind,
});

const terminal = (machine: MachineRow, holdId: string): CommandHold => ({
  id: machine.name,
  holdId,
  instance: machine.instance,
  uid: 501,
  session: "882f114d-370d-4f88-b4db-3d49de993655",
  boot: "guest-boot",
  pid: 123,
  birth: "18446744073709551615",
});

const observation = (id: string) =>
  ({ ...runningRead, type: "read", id }) as const;

const done = {
  type: "reported",
  status: "done",
  outcome: {},
  at: when,
} as const;

const stored = (
  store: Interface,
  resource: Operation["resource"],
  name: string
) =>
  Effect.fnUntraced(function* (
    state: MachineRow["state"] | CopyRow["state"] | "removed",
    step?: Pick<Operation, "id" | "kind" | "sequence"> & {
      readonly to?: typeof standard;
    }
  ) {
    const record =
      resource === "machine"
        ? Option.getOrUndefined(yield* store.findMachine(name))
        : Option.getOrUndefined(yield* store.findCopy(name));

    expect(record?.state ?? "removed").toBe(state);

    const openStep = Option.getOrUndefined(
      yield* store.operationOn(resource, name)
    );

    if (step === undefined) {
      expect(openStep).toBeUndefined();
    } else {
      expect(openStep).toMatchObject({
        ...step,
        resource,
        name,
        host: "linux",
        boot: "boot",
      });
    }
  });

const stop = (
  store: Interface,
  commandId: string,
  receipt: string,
  probe: Effect.Effect<ProbeResult> = Effect.die("unexpected probe"),
  force = false
) =>
  store.submit(
    { id: commandId, requestId: receipt, original: "input" },
    {
      command: "stop",
      name: "dev",
      force,
    },
    () => probe
  );

const settle = (store: Interface) =>
  store.advance("machine", "dev", (machine) => ({
    next: { ...machine, state: "made.settled" },
    finish: false,
  }));

layer(NodeServices.layer)((it) => {
  it.effect(
    "the oldest idle page commits once; a later holder can still win on the next page",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            for (let index = 32; index >= 0; index -= 1) {
              yield* store.insertMachine(
                row(`vm-${String(index).padStart(2, "0")}`, {
                  state: "made.settled",
                })
              );

              if (index === 32) {
                yield* TestClock.adjust("1 second");
              }
            }

            yield* TestClock.adjust("1798 seconds");
            expect(yield* store.stopIdle(newId)).toHaveLength(0);
          })
        );

        const first = yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("2 seconds");
              const page = yield* store.stopIdle(newId);
              expect(page).toHaveLength(32);

              const late = yield* store.holdMachine({ id: "vm-31" });
              yield* TestClock.adjust("10 seconds");
              expect(yield* store.stopIdle(newId)).toHaveLength(0);
              yield* store.releaseHold({ id: "vm-31", holdId: late.holdId });

              yield* TestClock.adjust("9 seconds");
              expect(yield* store.stopIdle(newId)).toHaveLength(0);

              return page[0];
            }),
          10
        );

        yield* TestClock.adjust("1 second");
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            expect(
              yield* Effect.flip(store.holdMachine({ id: "vm-32" }))
            ).toMatchObject({ _tag: "Busy", operationId: first?.id });
            expect(yield* store.stopIdle(newId)).toMatchObject([
              { name: "vm-31" },
            ]);
            expect(yield* store.stopIdle(newId)).toHaveLength(0);
          })
        );
      })
  );

  it.effect(
    "a viewer during startup cannot shorten the interval, or a later join extend it",
    () =>
      Effect.gen(function* () {
        const dir = yield* stateIn;
        yield* withStore(
          dir,
          (store) =>
            Effect.gen(function* () {
              const id = "dev";

              yield* store.saveHooks({
                name: "project",
                requestId: "define",
                ready: { argv: ["ready"], timeoutSeconds: 5 },
              });
              yield* store.insertMachine(
                row(id, {
                  hooks: "project",
                  state: "made.observing",
                  prepared: true,
                })
              );
              const advance = advancing(store, machineChart);
              const read = { ...runningRead, type: "read" } as const;
              yield* advance(id, read);
              const { holdId } = yield* store.holdMachine({ id, viewer: true });
              yield* store.releaseHold({ id, holdId });
              yield* TestClock.adjust("60 seconds");
              yield* advance(id, { type: "lost", error: failure });
              yield* advance(id, read);
              yield* TestClock.adjust("59 seconds");
              expect(yield* store.stopIdle(newId)).toHaveLength(0);

              yield* store.submit(
                { id: "join", requestId: "join", original: "input" },
                { command: "start", name: id },
                () => Effect.die("unexpected probe")
              );
              yield* TestClock.adjust("1 second");
              expect(yield* store.stopIdle(newId)).toHaveLength(0);
              yield* advance(id, read);
              expect(yield* store.stopIdle(newId)).toMatchObject([
                { name: id },
              ]);
            }),
          60
        );
      })
  );

  it.effect(
    "a restricted join stays failed after recovery but the machine still stops on time",
    () =>
      Effect.gen(function* () {
        const dir = yield* stateIn;
        const id = "dev";

        const join = (store: Interface) =>
          store.submit(
            { id: "join", requestId: "join", original: "input" },
            { command: "start", name: id },
            () => Effect.die("unexpected probe")
          );

        yield* withStore(dir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(
              row(id, { state: "made.settled", prepared: true })
            );
            const { holdId } = yield* store.holdMachine({ id });
            yield* store.releaseHold({ id, holdId });
            yield* TestClock.adjust("1 second");
            yield* join(store);
            const advance = advancing(store, machineChart);
            yield* advance(id, {
              ...runningRead,
              type: "read",
              seen: "restricted",
            });
            yield* TestClock.adjust("1 second");
            yield* advance(id, { ...runningRead, type: "read" });
            expect((yield* found(store, id)).error).toBeUndefined();
          })
        );

        yield* TestClock.adjust("1798 seconds");
        yield* withStore(dir, (store) =>
          Effect.gen(function* () {
            const answer = yield* join(store);
            expect(answer).toMatchObject({
              status: "failed",
              machine: { state: "running", phase: "failed" },
            });
            expect(answer.machine.startup).toBeUndefined();
            expect(yield* store.stopIdle(newId)).toMatchObject([{ name: id }]);
          })
        );
      })
  );

  it.effect(
    "expiry prevents renewal, wake and promotion even before pruning",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const id = "dev";

        const kept = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(row(id, { state: "made.settled" }));
            const reserve = store.holdMachine({ id });
            const { holdId } = yield* reserve;
            const machine = yield* store.reservation({ id, holdId });
            const renewed = yield* reserve;

            for (let n = 0; n < 64; n += 1) {
              yield* reserve;
            }

            yield* TestClock.adjust("179 seconds");
            yield* store.renewHold({ id, holdId: renewed.holdId });
            yield* TestClock.adjust("1 second");
            expect(
              yield* Effect.flip(store.renewHold({ id, holdId }))
            ).toMatchObject({ _tag: "HoldLost", id });

            expect(
              yield* Effect.flip(store.reservation({ id, holdId }))
            ).toMatchObject({ _tag: "HoldLost" });
            expect(
              yield* Effect.flip(store.promoteHold(terminal(machine, holdId)))
            ).toMatchObject({ _tag: "HoldLost" });

            const wake = store.submit(
              { id: "wake", requestId: "wake", original: "wake" },
              {
                command: "start",
                name: id,
                holdId,
              },
              () => Effect.die("unexpected probe")
            );

            expect(yield* Effect.flip(wake)).toMatchObject({
              _tag: "HoldLost",
            });

            yield* store.expire(yield* DateTime.now);

            return renewed.holdId;
          })
        );

        const db = new DatabaseSync(path.join(stateDir, databaseFile));

        try {
          expect(
            db
              .prepare("SELECT id FROM holds")
              .all()
              .map((item) => item["id"])
          ).toStrictEqual([kept]);
        } finally {
          db.close();
        }

        yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("180 seconds");
              yield* store.releaseHold({ id, holdId: kept });
              yield* store.expire(yield* DateTime.now);
              yield* TestClock.adjust("1798 seconds");
              expect(yield* store.stopIdle(newId)).toHaveLength(0);
              yield* TestClock.adjust("1 second");
              expect(yield* store.stopIdle(newId)).toMatchObject([
                { name: id },
              ]);
            }),
          1
        );
      })
  );

  it.effect(
    "promotion consumes one live hold; neither replay nor a stale exit can change its successor",
    () =>
      Effect.gen(function* () {
        const id = "dev";
        const stateDir = yield* stateIn;

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            const machine = yield* store.insertMachine(
              row(id, { state: "made.settled" })
            );

            const reserve = store.holdMachine({ id });
            const first = terminal(machine, (yield* reserve).holdId);
            const second = terminal(machine, (yield* reserve).holdId);

            expect(
              yield* Effect.flip(
                store.promoteHold({ ...first, instance: "other" })
              )
            ).toMatchObject({ _tag: "HoldLost" });
            yield* store.promoteHold(first);
            expect(yield* Effect.flip(store.renewHold(first))).toMatchObject({
              _tag: "HoldLost",
            });
            yield* store.releaseHold(first);
            expect(yield* Effect.flip(store.promoteHold(second))).toMatchObject(
              {
                _tag: "Busy",
              }
            );
            yield* store.endCommand(first);
            expect(yield* Effect.flip(store.promoteHold(first))).toMatchObject({
              _tag: "HoldLost",
            });
            yield* store.promoteHold(second);
            expect(yield* store.commandMachine(first)).toStrictEqual(
              Option.none()
            );
            yield* store.endCommand(first);
            const stale = { ...second, instance: "other" };
            yield* store.endCommand(stale);
            expect(yield* store.commandMachine(stale)).toStrictEqual(
              Option.none()
            );

            yield* TestClock.adjust("8 days");
            yield* store.expire(yield* DateTime.now);
            expect(yield* store.stopIdle(newId)).toHaveLength(0);
            expect(yield* store.commandHolds("", 1)).toStrictEqual([second]);
            const passive = operation(id, { kind: "stop" });
            yield* beginning(store, passive);
            expect(yield* store.operationOn("machine", id)).toStrictEqual(
              Option.none()
            );

            yield* store.endCommand(second);
            yield* begun(store, passive);
          })
        );
      })
  );

  it.effect(
    "a held stop outliving release can only confirm a no-op, refuse, or replay a delivery that won first",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const id = "dev";

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(row(id, { state: "made.settled" }));
            const reserve = store.holdMachine({ id });
            const first = yield* reserve;
            const release = store.releaseHold({ id, holdId: first.holdId });

            expect(
              yield* Effect.flip(
                stop(
                  store,
                  "one",
                  "pause",
                  Effect.as(Effect.orDie(release), { read: runningRead })
                )
              )
            ).toMatchObject({
              _tag: "Held",
              requestId: "pause",
            });

            const second = yield* reserve;

            const duplicate = Effect.gen(function* () {
              yield* store.releaseHold({ id, holdId: second.holdId });
              yield* stop(store, "winner", "later");

              return { read: runningRead };
            });

            expect(
              yield* stop(store, "two", "later", Effect.orDie(duplicate))
            ).toMatchObject({
              id: "winner",
              status: "pending",
            });
          })
        );
      })
  );

  it.effect(
    "only an accepted disruptive stop displaces a command and a pending promotion",
    () =>
      Effect.gen(function* () {
        const id = "dev";
        yield* withStore(yield* stateIn, (store) =>
          Effect.gen(function* () {
            const machine = yield* store.insertMachine(
              row(id, { state: "made.settled" })
            );

            const reserve = store.holdMachine({ id });
            const active = terminal(machine, (yield* reserve).holdId);
            yield* store.promoteHold(active);

            const probe = Effect.succeed({
              read: { ...runningRead, seen: "restricted" as const },
            });

            expect(
              yield* Effect.flip(stop(store, "stop", "held", probe))
            ).toMatchObject({ _tag: "Held" });

            const stopped = Effect.succeed({
              read: { ...runningRead, seen: "stopped" as const },
            });

            yield* stop(store, "noop", "noop", stopped, true);
            expect(yield* store.commandMachine(active)).toStrictEqual(
              Option.some(yield* found(store, id))
            );

            const pending = {
              ...terminal(machine, (yield* reserve).holdId),
              uid: 502,
            };

            yield* store.reservation(pending);
            yield* stop(store, "force", "force", probe, true);
            expect(yield* store.commandMachine(active)).toStrictEqual(
              Option.none()
            );
            expect(
              yield* Effect.flip(store.promoteHold(pending))
            ).toMatchObject({ _tag: "Busy" });
            yield* settle(store);
            expect(
              yield* Effect.flip(store.promoteHold(pending))
            ).toMatchObject({ _tag: "HoldLost" });
          })
        );
      })
  );

  it.effect("a failed delete keeps holds and publications", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;
      const id = "dev";

      const { command, reservations } = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          const machine = yield* store.insertMachine(
            row(id, { state: "made.settled" })
          );

          const reserve = store.holdMachine({ id });
          const active = terminal(machine, (yield* reserve).holdId);
          yield* store.promoteHold(active);

          return {
            command: active,
            reservations: yield* Effect.all([reserve, reserve]),
          };
        })
      );

      {
        using db = new DatabaseSync(path.join(stateDir, databaseFile));
        db.exec(`
            CREATE TRIGGER fail_delete AFTER UPDATE OF state ON machines
            BEGIN SELECT RAISE(FAIL, 'write failed'); END;
          `);
      }

      yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          const requestId = "drop";

          const endpoint = {
            id,
            instance: command.instance,
            endpointId: crypto.randomUUID(),
            mode: "http",
            guestPort: 8080,
          } as const;

          let active = false;
          yield* store.onWithdrawal(() => {
            active = false;
          });
          yield* store.insertPublication(endpoint, () => {
            active = true;
          });

          const forced = store.submit(
            { id: "delete", requestId, original: "force" },
            {
              name: id,
              command: "delete",
              force: true,
            },
            () => Effect.die("unexpected probe")
          );

          expect((yield* Effect.flip(forced))._tag).toBe("Internal");
          expect(yield* store.publication(endpoint)).toStrictEqual(
            Option.some(endpoint)
          );
          expect(active).toBe(true);
          expect(yield* store.findReceipt(requestId)).toStrictEqual(
            Option.none()
          );
          expect(yield* store.findCommand("delete")).toStrictEqual(
            Option.none()
          );
          expect((yield* found(store, id)).state).toBe("made.settled");

          expect(yield* store.commandMachine(command)).toStrictEqual(
            Option.some(yield* found(store, id))
          );

          for (const { holdId } of reservations) {
            yield* store.renewHold({ id, holdId });
          }
        })
      );
    })
  );

  it.effect(
    "receipts survive restart and deletion for seven days after refusal or completion, not submission",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const id = "stop-id";
        const requestId = "stop-request";

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(
              row("dev", { state: "made.settled", prepared: true })
            );
            yield* stop(store, id, requestId);
          })
        );
        yield* TestClock.adjust("8 days");
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.expire(yield* DateTime.now);
            expect(
              Option.getOrThrow(yield* store.findReceipt(requestId)).operation
            ).toMatchObject({ status: "pending" });
            yield* settle(store);

            for (let n = 0; n < 65; n += 1) {
              yield* stop(store, `op-${n}`, `request-${n}`);
              expect(
                (yield* Effect.flip(stop(store, `busy-${n}`, `blocked-${n}`)))
                  ._tag
              ).toBe("Busy");
              yield* settle(store);
            }

            yield* removing(store, "dev");
          })
        );
        yield* TestClock.adjust("167 hours");
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            expect(
              Option.getOrThrow(yield* store.findReceipt(requestId)).operation
            ).toMatchObject({
              id,
              status: "succeeded",
              machine: { id: "dev", state: "stopped" },
            });
            const blocked = "blocked-0";
            const reason = yield* Effect.flip(stop(store, "repeat", blocked));
            expect(reason).toMatchObject({
              _tag: "Busy",
              operationId: "op-0",
              next: "follow",
              requestId: blocked,
              action: "stopMachine",
              id: "dev",
            });
            expect(
              Option.getOrThrow(yield* store.findReceipt(blocked)).operation
            ).toStrictEqual({ refused: reason });
            yield* TestClock.adjust("1 hour");
            expect(yield* store.findReceipt(blocked)).toStrictEqual(
              Option.none()
            );
            expect(yield* store.findCommand(id)).toStrictEqual(Option.none());
            yield* store.expire(yield* DateTime.now);
            expect(yield* store.findReceipt(requestId)).toStrictEqual(
              Option.none()
            );
          })
        );
        const db = new DatabaseSync(path.join(stateDir, databaseFile));

        try {
          expect(
            db.prepare("SELECT id FROM machine_commands").all()
          ).toStrictEqual([]);
          expect(
            db.prepare("SELECT request_id FROM receipts").all()
          ).toStrictEqual([]);
        } finally {
          db.close();
        }
      })
  );

  it.effect(
    "a placement lost before the write records nothing and cannot invalidate a previously admitted request",
    () =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* stateIn });
        let available = false;

        const candidates = [
          { id: "linux", draining: false, eligible: () => available },
        ];

        const submit = store.submit(
          { id: "create", requestId: "create", original: "machine" },
          {
            command: "create",
            row: row("dev"),
            read: firstRead("machine"),
            candidates,
          },
          () => Effect.die("unexpected probe")
        );

        const accept = store.acceptBuild(
          {
            requestId: "build",
            target: "web",
            original: "recipe",
            effective: "input",
          },
          { ...row("builder"), owner: "build" },
          firstRead("build"),
          { candidates, builder: {} }
        );

        expect((yield* Effect.flip(submit))._tag).toBe("Conflict");
        expect((yield* Effect.flip(accept))._tag).toBe("Conflict");
        expect(yield* store.machines).toStrictEqual([]);
        expect(yield* store.findReceipt("create")).toStrictEqual(Option.none());
        expect(yield* store.findReceipt("build")).toStrictEqual(Option.none());
        available = true;
        const machine = yield* submit;
        const build = yield* accept;
        available = false;
        expect((yield* submit).id).toBe(machine.id);
        expect((yield* accept).id).toBe(build.id);
      })
  );

  it.effect(
    "build receipts last seven days from failure, not submission or cleanup",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const requestId = "original";
        const owner = "build";
        const target = "web";

        const build = {
          requestId,
          target,
          original: "recipe",
          effective: "input",
        };

        const builder = { ...row("builder"), owner };
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.acceptBuild(
              build,
              builder,
              firstRead(owner),
              placement
            );

            for (let n = 0; n < 65; n += 1) {
              yield* store.joinBuild(
                { ...build, requestId: `joined-${n}` },
                builder.source
              );
            }

            yield* TestClock.adjust("8 days");
            yield* store.expire(yield* DateTime.now);
            expect(
              Option.getOrThrow(yield* store.findReceipt(requestId)).operation
            ).toMatchObject({ status: "building" });

            yield* store.advanceSnapshot(target, () => ({
              current: null,
              error: new Internal({ message: "revoked" }),
            }));
          })
        );

        yield* TestClock.adjust("167 hours");
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            expect(
              Option.getOrThrow(yield* store.findReceipt(requestId)).operation
            ).toMatchObject({ status: "failed", cleanupPending: true });
            yield* TestClock.adjust("1 hour");
            expect(yield* store.findReceipt(requestId)).toStrictEqual(
              Option.none()
            );
            yield* store.acceptBuild(
              build,
              { ...row("next"), owner: "next" },
              firstRead("next"),
              placement
            );
            yield* store.expire(yield* DateTime.now);
            expect(yield* store.findReceipt("joined-64")).toStrictEqual(
              Option.none()
            );
            expect(
              Option.getOrThrow(yield* store.findReceipt(requestId)).operation
            ).toMatchObject({ id: "next" });
            const pending = yield* store.pending("");
            expect(
              pending.find((job) => job.operation.id === owner)
            ).toMatchObject({
              builder: { owner },
              operation: { status: "failed", cleanupPending: true },
            });
            yield* removing(store, "builder");
            expect(yield* store.findSnapshotOperation(owner)).toStrictEqual(
              Option.none()
            );
          })
        );
      })
  );

  it.effect(
    "save compares command keys in fixed order but arguments in caller order, until the receipt expires",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const name = "api";
        const requestId = "first";

        const start = {
          argv: ["start", "one", "two"],
          timeoutSeconds: 30,
        } as const;

        const ready = { argv: ["check"], timeoutSeconds: 60 } as const;

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.saveHooks({ name, requestId, start, ready });

            for (let n = 0; n < 65; n += 1) {
              yield* store.saveHooks({ name, requestId: `clear-${n}` });
            }

            yield* TestClock.adjust("167 hours");
            yield* store.saveHooks({
              name,
              requestId,
              ready,
              start: { timeoutSeconds: 30, argv: start.argv },
            });

            const edit = {
              name,
              requestId,
              ready,
              start: { ...start, argv: ["start", "two", "one"] },
            } as const;

            expect((yield* Effect.flip(store.saveHooks(edit)))._tag).toBe(
              "Conflict"
            );
            expect(yield* store.getHooks(name)).toStrictEqual({ name });
            yield* TestClock.adjust("1 hour");
            expect(yield* store.findReceipt(requestId)).toStrictEqual(
              Option.none()
            );
            yield* store.saveHooks(edit);
            yield* store.expire(yield* DateTime.now);
            expect(yield* store.getHooks(name)).toStrictEqual({
              name,
              ready,
              start: edit.start,
            });
          })
        );
        using db = new DatabaseSync(path.join(stateDir, databaseFile));
        expect(
          db
            .prepare("SELECT request_id FROM receipts")
            .all()
            .map((entry) => entry["request_id"])
        ).toStrictEqual([requestId]);
      })
  );

  it.effect(
    "a refused resume keeps the previous boot's hooks; a lost report keeps the committed selection",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const selected = () => {
          using db = new DatabaseSync(path.join(stateDir, databaseFile), {
            readOnly: true,
          });

          const saved = db
            .prepare(
              "SELECT definition FROM selected_hooks WHERE machine='dev'"
            )
            .get();

          return Schema.decodeUnknownSync(
            Schema.fromJsonString(Schema.Unknown)
          )(saved?.["definition"]);
        };

        const hooks = "api";
        const first = { start: { argv: ["one"], timeoutSeconds: 5 } } as const;

        const second = {
          ready: { argv: ["two"], timeoutSeconds: 10 },
        } as const;

        const stopped = {
          type: "read",
          seen: "stopped",
          boot: freshBoot("boot"),
          id: "start",
          at: when,
          unexpectedState: failure,
        } as const;

        const held = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.saveHooks({
              name: hooks,
              requestId: "first",
              ...first,
            });
            yield* store.insertMachine(
              row("dev", { hooks, state: "made.observing" })
            );
            yield* store.saveHooks({
              name: hooks,
              requestId: "second",
              ...second,
            });
            yield* insertCopy(store, copy("snap"));
            yield* beginning(store, copyOperation("snap", "publish"));

            const lease = Option.getOrThrow(
              yield* store.operationOn("copy", "snap")
            );

            expect(
              (yield* advancing(store, machineChart)("dev", stopped)).at
            ).toBe("busy");

            return lease;
          })
        );

        expect(selected()).toStrictEqual(first);

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            expect((yield* found(store, "dev")).startup).toStrictEqual({
              remaining: ["start"],
            });
            yield* finishing(store, held);
            expect(
              yield* advancing(store, machineChart)("dev", stopped)
            ).toMatchObject({
              at: "written",
              next: { startup: { remaining: ["ready"] } },
            });
            yield* store.saveHooks({ name: hooks, requestId: "clear" });
          })
        );
        expect(selected()).toStrictEqual(second);

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            const advance = advancing(store, machineChart);
            yield* advance("dev", { type: "lost", error: failure });
            yield* advance("dev", { ...stopped, id: "retry" });
            expect((yield* found(store, "dev")).startup).toStrictEqual({
              remaining: ["ready"],
            });
          })
        );
        expect(selected()).toStrictEqual(second);
      })
  );

  it.effect(
    "upgrading keeps machines and the build key without enabling wake",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const rows = [
          row("dev", {
            runtime: presets.tart.traits.runtime,
            handle: Handle.make("dev-handle"),
            state: "made.failed",
            prepared: true,
            desired: "stopped",
            error: new Internal({ message: "guest failed to start" }),
            resize: { cpu: 2, memoryMiB: 1024, diskGiB: 20 },
            platform: "macos",
          }),
          row("stopped", {
            state: "made.settled",
            desired: "stopped",
            createdAt: DateTime.makeUnsafe("2026-10-04T12:00:30Z"),
          }),
          row("copy", {
            createdAt: DateTime.makeUnsafe("2026-10-04T12:01:00Z"),
            state: "undone",
            undoneAt: DateTime.makeUnsafe("2026-10-04T12:02:00Z"),
          }),
        ];

        const fingerprint = yield* withStore(stateDir, (store) =>
          Effect.forEach(rows, (given) => store.insertMachine(given), {
            discard: true,
          }).pipe(Effect.as(store.fingerprint("build")))
        );

        for (const format of [beforePublications, beforeIdleWake]) {
          downgrade(stateDir, format);

          const [listed, one, held] = yield* withStore(stateDir, (store) => {
            expect(store.fingerprint("build")).toBe(fingerprint);

            return Effect.all([
              store.machines,
              store.findMachine("copy"),
              store.holdMachine({ id: "stopped" }),
            ]);
          });

          expect(held.idleStopped).toBeUndefined();

          expect(formatOf(stateDir)).toBe(applicationId);

          expect(listed).toStrictEqual(rows);
          expect(Option.getOrUndefined(one)).toStrictEqual(rows[2]);
        }
      })
  );

  it.effect(
    "what a restart needs survives a reopen: leases, sequence numbers, operation boots, copies",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const snap = copy("snap");
        const owner = snap.build;
        const builder = { ...row("dev"), owner };
        const make = firstRead("make");

        const held = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.acceptBuild(
              {
                requestId: owner,
                target: owner,
                original: owner,
                effective: owner,
              },
              builder,
              make,
              placement
            );
            yield* store.insertCopy(snap);
            expect(store.snapshotChanged.isOpen()).toBe(false);

            return Option.getOrThrow(
              yield* store.operationOn("machine", builder.name)
            );
          })
        );

        expect(held).toMatchObject({
          id: make.id,
          kind: "make",
          boot: make.boot,
        });

        const publish = copyOperation(snap.name, "publish");

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            expect(yield* store.copies).toStrictEqual([snap]);
            expect(yield* beginning(store, publish)).toStrictEqual({
              at: "busy",
              by: held,
            });
            yield* finishing(store, held);
          })
        );

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* beginning(store, publish);

            const reader = Option.getOrThrow(
              yield* store.operationOn("copy", snap.name)
            );

            expect(reader.sequence).toBeGreaterThan(held.sequence);
            expect(
              yield* beginning(store, operation(builder.name))
            ).toStrictEqual({ at: "busy", by: reader });
          })
        );
      })
  );

  it.effect(
    "a second owner of the state dir is refused while the first holds it",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const second = yield* withStore(stateDir, () => opening(stateDir));

        expect(second._tag).toBe("CannotStart");
        expect(second.message).toContain(
          "another control plane process holds state dir"
        );
        expect(
          yield* withStore(stateDir, (store) => store.machines)
        ).toStrictEqual([]);
      })
  );

  it.effect(
    "another process can't open the state dir while the control plane holds it",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const file = path.join(stateDir, databaseFile);

        const reader = yield* withStore(stateDir, () =>
          Effect.sync(() => {
            try {
              execFileSync(
                process.execPath,
                [
                  "-e",
                  `new (require("node:sqlite").DatabaseSync)(process.argv[1]).prepare("SELECT 1 FROM machines").all()`,
                  file,
                ],
                { stdio: "pipe" }
              );

              return "read";
            } catch (error) {
              return error instanceof Error ? error.message : "failed";
            }
          })
        );

        expect(reader).toContain("database is locked");
      })
  );

  it.effect(
    "a full database fails a transaction with SQLite's own error, which rolled it back",
    () =>
      Effect.gen(function* () {
        const db = new DatabaseSync(":memory:");

        db.exec("CREATE TABLE blobs (data BLOB) STRICT");
        db.exec("PRAGMA max_page_count = 4");

        const error = yield* transaction(db, "write a blob", () => {
          db.prepare("INSERT INTO blobs VALUES (?)").run(
            new Uint8Array(1 << 20)
          );
        }).pipe(Effect.flip);

        expect(error.message).toBe(
          "state database: write a blob: database or disk is full"
        );
        expect(db.isTransaction).toBe(false);
        db.close();
      })
  );

  it.effect(
    "a directory that holds other files, as a mount point holds lost+found, is used",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        yield* mkdir(path.join(stateDir, "lost+found"));
        yield* write(path.join(stateDir, "notes.txt"), "mine\n");

        expect(
          yield* withStore(stateDir, (store) => store.machines)
        ).toStrictEqual([]);
        expect((yield* readDirectory(stateDir)).toSorted()).toStrictEqual([
          "lost+found",
          "notes.txt",
          databaseFile,
          `${databaseFile}.key`,
        ]);
      })
  );

  for (const id of [0, 0x63_62_78_83]) {
    it.effect(
      `a database with application ID ${id} is refused without erasing it`,
      () =>
        Effect.gen(function* () {
          const other = yield* stateIn;
          yield* mkdir(other);
          const file = path.join(other, databaseFile);
          const foreign = new DatabaseSync(file);
          foreign.exec(`PRAGMA application_id = ${id}`);
          foreign.exec("CREATE TABLE other (x); INSERT INTO other VALUES (42)");
          foreign.close();

          const error = yield* opening(other);

          expect(error._tag).toBe("CannotStart");
          expect(error.message).toContain(
            "isn't a control plane database this clankerbox reads"
          );
          const kept = new DatabaseSync(file, { readOnly: true });
          expect(kept.prepare("SELECT x FROM other").get()?.["x"]).toBe(42);
          kept.close();
        })
    );
  }

  it.effect(
    "an empty database file, as a crash during init leaves, is initialized",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        yield* mkdir(stateDir);
        yield* write(path.join(stateDir, databaseFile), "");

        expect(
          yield* withStore(stateDir, (store) => store.machines)
        ).toStrictEqual([]);
      })
  );

  it.effect(
    "a key from a different backup cannot change how a restart compares requests",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        yield* withStore(stateDir, (store) => store.machines);
        downgrade(stateDir, beforePublications);
        yield* write(
          path.join(stateDir, `${databaseFile}.key`),
          "x".repeat(32)
        );
        expect((yield* opening(stateDir))._tag).toBe("CannotStart");
        expect(formatOf(stateDir)).toBe(beforePublications);
      })
  );

  it.effect(
    "a database whose tables the control plane cannot read is refused",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        yield* mkdir(stateDir);
        const db = new DatabaseSync(path.join(stateDir, databaseFile));
        db.exec(`PRAGMA application_id = ${applicationId}`);
        db.exec("CREATE TABLE machines (name TEXT PRIMARY KEY) STRICT");
        db.close();

        const error = yield* opening(stateDir);

        expect(error._tag).toBe("CannotStart");
        expect(error.message).toContain(path.join(stateDir, databaseFile));
        expect(error.message).toContain("no such column");
      })
  );

  it.effect("reusing a name rejects the old instance's publish", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;

      const rows = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          const previous = yield* store.insertMachine(
            row("dev", { state: "made.settled" })
          );

          const late = store.insertPublication(
            {
              id: previous.name,
              instance: previous.instance,
              endpointId: crypto.randomUUID(),
              mode: "tcp",
              port: 20_000,
              guestPort: 22,
            },
            () => {
              throw new Error("activated a stale route");
            }
          );

          yield* store.submit(
            { id: "delete", requestId: "remove", original: "remove" },
            { command: "delete", name: "dev" },
            () => Effect.die("unexpected probe")
          );
          expect((yield* Effect.flip(late))._tag).toBe("NotFound");
          yield* removing(store, "dev");
          yield* store.insertMachine(
            row("dev", { state: "made.settled", instance: "replacement" })
          );
          expect((yield* Effect.flip(late))._tag).toBe("NotFound");
          expect(yield* store.lastPublishedPort).toBe(0);
          expect(yield* store.publications()).toStrictEqual([]);
          yield* store.insertMachine(row("gone"));
          yield* removing(store, "gone");
          yield* removing(store, "gone");

          return yield* store.machines;
        })
      );

      expect(rows.map(({ name }) => name)).toStrictEqual(["dev"]);
    })
  );

  it.effect(
    "advance writes the row decide answers, and only it, and a key set to undefined clears its column; the row it was given writes nothing; no row answers absent",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const before = row("dev", {
          error: new Internal({ message: "earlier" }),
        });

        const [same, unchanged, written, current, other, gone] =
          yield* withStore(stateDir, (store) =>
            Effect.gen(function* () {
              yield* store.insertMachine(before);
              yield* store.insertMachine(row("other"));

              return [
                yield* store.advance("machine", "dev", (given) => ({
                  next: given,
                  finish: false,
                })),
                yield* found(store, "dev"),
                yield* store.advance("machine", "dev", (given) => ({
                  next: {
                    ...given,
                    state: "made.settled",
                    prepared: true,
                    error: undefined,
                  },
                  finish: false,
                })),
                yield* found(store, "dev"),
                yield* found(store, "other"),
                yield* store.advance("machine", "gone", (given) => ({
                  next: given,
                  finish: false,
                })),
              ] as const;
            })
          );

        const after = {
          ...before,
          revision: 1,
          state: "made.settled",
          prepared: true,
          error: undefined,
        } as const;

        expect(same).toStrictEqual({
          at: "written",
          next: before,
          moved: false,
        });
        expect(unchanged).toStrictEqual(before);
        expect(written).toStrictEqual({
          at: "written",
          next: after,
          moved: true,
        });
        expect(current).toStrictEqual(after);
        expect(other).toStrictEqual(row("other"));
        expect(gone).toStrictEqual({ at: "absent" });
      })
  );

  it.effect("a machine's every column writes through advance", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;

      const fields = {
        instance: "abcd",
        createdAt: DateTime.makeUnsafe("2026-10-04T12:01:00Z"),
        runtime: presets.tart.traits.runtime,
        owner: undefined,
        platform: "macos",
        cpu: 8,
        memoryMiB: 2048,
        diskGiB: 40,
        host: "mac",
        handle: Handle.make("abcd-handle"),
        desired: "stopped",
        state: "undoing.held",
        prepared: true,
        error: new NotFound({ message: "no copy snap", id: "snap" }),
        resize: expanded,
        source: { type: "snapshot", name: "web", copy: "snap" },
        undoneAt: DateTime.makeUnsafe("2026-10-04T12:02:00Z"),
      } as const;

      const written = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.acceptBuild(
            {
              requestId: "request",
              target: "web",
              original: "recipe",
              effective: "input",
            },
            { ...row("dev"), owner: "builder" },
            firstRead("builder"),
            placement
          );
          yield* store.advance("machine", "dev", (given) => ({
            next: { ...given, ...fields },
            finish: false,
          }));

          return yield* found(store, "dev");
        })
      );

      expect(written).toStrictEqual(row("dev", { ...fields, revision: 1 }));
    })
  );

  it.effect(
    "a machine or copy stored at an unknown chart leaf cannot be read",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(row("dev"));
            yield* insertCopy(store, copy("snap"));
          })
        );

        {
          using db = new DatabaseSync(path.join(stateDir, databaseFile));
          db.exec(`
            UPDATE machines SET state = 'made.nowhere' WHERE name = 'dev';
            UPDATE copies SET state = 'publishing.nowhere' WHERE name = 'snap';
          `);
        }

        const [machineError, copyError] = yield* withStore(stateDir, (store) =>
          Effect.all([
            Effect.flip(store.findMachine("dev")),
            Effect.flip(store.findCopy("snap")),
          ])
        );

        expect(machineError._tag).toBe("Internal");
        expect(machineError.message).toContain("read dev");
        expect(copyError._tag).toBe("Internal");
        expect(copyError.message).toContain("read copy snap");
      })
  );

  it.effect(
    "ordinary machine writes wake snapshot work only when the last pin on a retired disk commits",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const source = { type: "snapshot", name: "web", copy: "snap" } as const;

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* insertCopy(
              store,
              copy(source.copy, { state: "ready", build: source.name })
            );
            yield* store.advanceSnapshot(source.name, () => ({
              current: source.copy,
            }));
            yield* store.snapshotChanged.close;

            for (const name of ["dev", "one", "last"]) {
              yield* store.insertMachine(row(name, { source }));
            }

            yield* settle(store);
            expect(store.snapshotChanged.isOpen()).toBe(false);
            yield* store.advanceSnapshot(source.name, () => ({
              current: null,
            }));
            expect(store.snapshotChanged.isOpen()).toBe(true);
            yield* store.snapshotChanged.close;
            yield* removing(store, "one");
            expect(store.snapshotChanged.isOpen()).toBe(false);
          })
        );

        const file = path.join(stateDir, databaseFile);
        {
          using db = new DatabaseSync(file);
          db.exec(`CREATE TRIGGER abort_removal BEFORE DELETE ON machines
                   BEGIN SELECT RAISE(FAIL, 'kept'); END`);
        }

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* Effect.flip(removing(store, "last"));
            expect(store.snapshotChanged.isOpen()).toBe(false);
          })
        );
        {
          using db = new DatabaseSync(file);
          db.exec("DROP TRIGGER abort_removal");
        }

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* removing(store, "last");
            expect(store.snapshotChanged.isOpen()).toBe(true);
          })
        );
      })
  );

  it.effect(
    "a shared copy and the host executing its cleanup both retain their binding",
    () =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* stateIn });
        yield* insertCopy(
          store,
          copy("shared", { host: "publisher", state: "deleting.due" })
        );

        const cleanup = {
          ...copyOperation("shared", "deleteCopy"),
          host: "executor",
        };

        yield* beginning(store, cleanup);
        expect(yield* store.referencedHosts).toStrictEqual(
          new Set(["publisher", "executor"])
        );
        yield* finishing(store, cleanup);
        expect(yield* store.referencedHosts).toStrictEqual(
          new Set(["publisher"])
        );
      })
  );

  it.effect(
    "a step waits for the oldest conflicting owner or reader, never another reader",
    () =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* stateIn });
        yield* store.insertMachine(row("dev"));
        yield* store.insertMachine(row("web"));
        yield* insertCopy(store, copy("dev"));
        yield* insertCopy(store, copy("web"));

        const machine = operation("dev");
        const publish = copyOperation("dev", "publish");
        const other = copyOperation("web", "publish");
        const discard = copyOperation("dev", "deleteCopy");

        expect((yield* beginning(store, operation("web"))).at).toBe("written");

        for (const [first, second, waiting] of [
          [machine, discard, publish],
          [discard, machine, publish],
          [publish, other, machine],
          [other, publish, machine],
        ] as const) {
          expect((yield* beginning(store, first)).at).toBe("written");
          expect((yield* beginning(store, second)).at).toBe("written");

          for (const by of [first, second]) {
            expect(yield* beginning(store, waiting)).toMatchObject({
              at: "busy",
              by,
            });
            yield* finishing(store, by);
          }
        }
      }).pipe(Effect.scoped)
  );

  it.effect(
    "a refused or rolled-back step takes neither the lease nor the hook attempt",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const hooks = "api";
        const beforeStop = { argv: ["cleanup"], timeoutSeconds: 5 } as const;

        const running = {
          type: "read",
          seen: "running",
          boot: freshBoot("boot"),
          at: when,
          unexpectedState: failure,
        } as const;

        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.saveHooks({
              name: hooks,
              requestId: "hooks",
              beforeStop,
            });
            yield* store.insertMachine(
              row("other", {
                hooks,
                state: "made.observing",
                desired: "stopped",
              })
            );
          })
        );

        {
          using db = new DatabaseSync(path.join(stateDir, databaseFile));
          db.exec(`
            CREATE TRIGGER fail_claim AFTER UPDATE OF stop_owner ON selected_hooks
            WHEN NEW.stop_owner='broken'
            BEGIN SELECT RAISE(FAIL, 'claim failed'); END;
          `);
        }

        const [taken, refused, after, none, broken, devs, others, thrown] =
          yield* withStore(stateDir, (store) =>
            Effect.gen(function* () {
              yield* store.insertMachine(row("dev"));

              const first = yield* store.advance("machine", "dev", starting(2));

              const second = yield* store.advance(
                "machine",
                "dev",
                starting(3)
              );

              return [
                first,
                second,
                yield* found(store, "dev"),
                yield* store.advance("machine", "gone", starting(4)),
                yield* Effect.flip(
                  advancing(store, machineChart)("other", {
                    ...running,
                    id: "broken",
                  })
                ),
                yield* store.operationOn("machine", "dev"),
                yield* store.operationOn("machine", "other"),
                yield* Effect.flip(
                  store.advance("machine", "other", () => {
                    throw new Error("a chart threw");
                  })
                ),
              ] as const;
            })
          );

        expect(taken.at).toBe("written");
        expect(refused).toStrictEqual({
          at: "busy",
          by: Option.getOrThrow(devs),
        });
        expect(after).toStrictEqual(
          row("dev", { state: "made.stepping.starting", boots: 2, revision: 1 })
        );
        expect(none).toStrictEqual({ at: "absent" });
        expect(broken.message).toContain("claim failed");
        expect(Option.map(devs, ({ name }) => name)).toStrictEqual(
          Option.some("dev")
        );
        expect(others).toStrictEqual(Option.none());
        expect(thrown.message).toContain("a chart threw");

        const hook = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* advancing(store, machineChart)("other", {
              ...running,
              id: "retry",
            });

            const retry = Option.getOrThrow(
              yield* store.operationOn("machine", "other")
            );

            return yield* store.leaveHook(retry);
          })
        );

        expect(hook).toStrictEqual(beforeStop);
      })
  );

  it.effect(
    "a watch hears a finish that leaves the row as it was, and neither another row's write nor an advance that writes nothing",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const early = yield* withStore(stateDir, (store) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* store.insertMachine(row("dev"));
              yield* store.insertMachine(row("web"));
              yield* beginning(store, operation("dev"));

              const written = yield* store.watch;
              const heard = yield* Effect.forkChild(written("machine", "dev"));

              yield* store.advance("machine", "web", (given) => ({
                next: { ...given, state: "made.observing" },
                finish: false,
              }));
              yield* store.advance("machine", "dev", (given) => ({
                next: given,
                finish: false,
              }));
              yield* Effect.yieldNow;

              const polled = yield* Effect.sync(() => heard.pollUnsafe());

              yield* store.advance("machine", "dev", (given) => ({
                next: given,
                finish: true,
              }));

              yield* Fiber.join(heard);

              return polled;
            })
          )
        );

        expect(early).toBeUndefined();
      })
  );

  it.effect(
    "the machine and its open step agree from initial submission through recovery and resize",
    () =>
      Effect.gen(function* () {
        const dir = yield* stateIn;
        const handle = Handle.make("vm");
        const make = { kind: "make", id: "first", sequence: 1 } as const;

        yield* withStore(dir, (store) =>
          Effect.gen(function* () {
            yield* store.saveHooks({
              name: "api",
              requestId: "hooks",
              ready: { argv: ["ready"], timeoutSeconds: 5 },
            });
            yield* store.submit(
              { id: "create", requestId: "create", original: "input" },
              {
                command: "create",
                candidates: placement.candidates,
                row: row("dev", { hooks: "api" }),
                read: observation("first"),
              },
              () => Effect.die("unexpected probe")
            );
            yield* stored(store, "machine", "dev")("making.sent", make);
            yield* advancing(store, machineChart)("dev", {
              type: "ran",
              handle,
            });
          })
        );

        yield* withStore(dir, (store) =>
          Effect.gen(function* () {
            const advance = advancing(store, machineChart);
            const expectDev = stored(store, "machine", "dev");

            yield* expectDev("making.sent", make);
            expect((yield* found(store, "dev")).handle).toBe(handle);
            yield* advance("dev", done);
            yield* expectDev("made.observing");
            yield* advance("dev", observation("verify"));
            yield* expectDev("made.stepping.starting", {
              kind: "start",
              id: "verify",
              sequence: 2,
            });
            yield* advance("dev", done);
            yield* expectDev("made.observing");
            yield* advance("dev", observation("hook"));
            yield* expectDev("made.stepping.startup", {
              kind: "startup",
              id: "hook",
              sequence: 3,
            });
            yield* advance("dev", { type: "lost", error: failure });
            yield* expectDev("made.observing");
            yield* advance("dev", observation("settle"));
            yield* expectDev("made.settled");
            yield* advance("dev", { type: "resize", sizes: standard });
            yield* advance("dev", observation("grow"));
          })
        );

        yield* withStore(dir, (store) =>
          Effect.gen(function* () {
            const expectDev = stored(store, "machine", "dev");
            yield* expectDev("made.stepping.resizing", {
              kind: "resize",
              id: "grow",
              sequence: 4,
              to: standard,
            });
            expect((yield* found(store, "dev")).resize).toBeUndefined();
            yield* advancing(store, machineChart)("dev", {
              type: "reported",
              status: "failed",
              error: failure,
              outcome: {},
            });
            yield* expectDev("made.failed");
          })
        );
      })
  );

  it.effect(
    "publishers share the builder until their reports, even while draining; copy deletion leaves it free",
    () =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* stateIn });
        const machine = advancing(store, machineChart);
        const disk = advancing(store, copyChart);
        const expectDev = stored(store, "machine", "dev");
        const expectDeleted = stored(store, "copy", "deleted");
        const expectKept = stored(store, "copy", "kept");

        const publication = {
          kind: "publish",
          id: "saving",
          sequence: 3,
        } as const;

        yield* store.insertMachine(
          row("dev", { state: "made.observing", desired: "stopped" })
        );
        yield* store.insertMachine(row("other"));
        yield* insertCopy(store, copy("deleted"));
        yield* insertCopy(store, copy("kept"));
        yield* disk("deleted", observation("saving"));
        yield* expectDeleted("publishing.sent", publication);
        yield* disk("kept", observation("second"));
        yield* expectKept("publishing.sent", {
          kind: "publish",
          id: "second",
          sequence: 4,
        });
        yield* disk("deleted", { type: "delete" });
        yield* expectDeleted("deleting.draining", publication);
        yield* disk("kept", {
          type: "reported",
          status: "done",
          handle: { _tag: "local", value: Handle.make("saved") },
        });
        yield* expectKept("ready");

        expect(yield* machine("dev", observation("refused"))).toMatchObject({
          at: "busy",
          by: publication,
        });
        yield* expectDev("made.observing");
        yield* disk("deleted", {
          type: "reported",
          status: "done",
          handle: { _tag: "local", value: Handle.make("older") },
        });
        yield* expectDeleted("deleting.due");
        yield* disk("deleted", observation("erase"));
        yield* expectDeleted("deleting.sent", {
          kind: "deleteCopy",
          id: "erase",
          sequence: 5,
        });
        const stopping = { kind: "stop", id: "halt", sequence: 6 } as const;
        yield* machine("dev", observation("halt"));
        yield* expectDev("made.stepping.stopping", stopping);
        yield* disk("deleted", { type: "reported", status: "done" });
        yield* expectDeleted("removed");

        yield* insertCopy(store, copy("late"));
        expect(yield* disk("late", observation("refused"))).toMatchObject({
          at: "busy",
          by: stopping,
        });
        yield* stored(store, "copy", "late")("publishing.due");
        yield* machine("dev", { type: "delete" });
        yield* expectDev("deleting.draining", stopping);
        yield* machine("dev", done);
        yield* expectDev("deleting.due");
        yield* machine("dev", observation("remove"));
        yield* expectDev("deleting.sent", {
          kind: "remove",
          id: "remove",
          sequence: 8,
        });
        yield* machine("dev", done);
        yield* expectDev("removed");
        yield* expectKept("ready");
        expect(yield* store.machines).toStrictEqual([row("other")]);
      })
  );

  it.effect(
    "expiry removes old failed machine rows but keeps outstanding snapshot cleanup",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const before = DateTime.makeUnsafe("2026-10-05T00:00:00Z");
        const earlier = DateTime.makeUnsafe("2026-10-04T23:59:59Z");
        const error = new Internal({ message: "failed" });

        const failedRow = (name: string, undoneAt: DateTime.Utc) =>
          row(name, { state: "undone", error, undoneAt });

        const [machines, copies] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(failedRow("old", earlier));
            yield* store.insertMachine(failedRow("at", before));
            yield* store.insertMachine(row("live", { state: "made.failed" }));
            yield* insertCopy(
              store,
              copy("failed", { state: "failed", error })
            );
            yield* insertCopy(store, copy("ready", { state: "ready" }));
            yield* store.expire(before);

            return [
              (yield* store.machines).map(({ name }) => name),
              (yield* store.copies).map(({ name }) => name),
            ] as const;
          })
        );

        expect(machines.toSorted()).toStrictEqual(["at", "live"]);
        expect(copies.toSorted()).toStrictEqual(["failed", "ready"]);
      })
  );

  it.effect("a copy survives every leaf and is unique per build", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;
      const error = new Internal({ message: "ENOSPC" });

      const rows = copyChart.leaves.map((state) =>
        copy(state, {
          state,
          ...(state === "failed" || state.startsWith("discarding")
            ? { error }
            : {}),
        })
      );

      const store = yield* open({ stateDir });
      yield* Effect.forEach(rows, (given) => insertCopy(store, given), {
        discard: true,
      });
      const listed = yield* store.copies;
      expect(
        listed.toSorted((a, b) => a.name.localeCompare(b.name))
      ).toStrictEqual(rows.toSorted((a, b) => a.name.localeCompare(b.name)));
      yield* Effect.flip(
        store.insertCopy(copy("duplicate", { build: "ready", host: "other" }))
      );
      expect(yield* store.findCopy("duplicate")).toStrictEqual(Option.none());
    })
  );

  it.effect(
    "a copy's advance writes only that copy, and clears with undefined",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const error = new Internal({ message: "EBUSY" });

        const [failed, cleared, other, none] = yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              yield* insertCopy(store, copy("snap"));
              yield* insertCopy(store, copy("other"));
              yield* store.advance("copy", "snap", (given) => ({
                next: { ...given, state: "failed", error },
                finish: false,
              }));

              const first = yield* store.findCopy("snap");

              yield* store.advance("copy", "snap", (given) => ({
                next: {
                  ...given,
                  state: "deleting.due",
                  error: undefined,
                },
                finish: false,
              }));

              return [
                first,
                yield* store.findCopy("snap"),
                yield* store.findCopy("other"),
                yield* store.advance("copy", "gone", () => ({
                  next: "removed",
                  finish: false,
                })),
              ] as const;
            })
        );

        expect(failed).toStrictEqual(
          Option.some(copy("snap", { state: "failed", error }))
        );
        expect(cleared).toStrictEqual(
          Option.some(copy("snap", { state: "deleting.due" }))
        );
        expect(other).toStrictEqual(Option.some(copy("other")));
        expect(none).toStrictEqual({ at: "absent" });
      })
  );
});
