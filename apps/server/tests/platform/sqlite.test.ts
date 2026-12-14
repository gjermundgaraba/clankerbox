import { execFileSync } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Handle } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import {
  Conflict,
  Internal,
  NotFound,
  sizeClasses,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  mkdir,
  readDirectory,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Arbitrary,
  DateTime,
  Effect,
  Fiber,
  Option,
  Result,
  Schema,
} from "effect";
import { expect } from "vite-plus/test";

import { advancing } from "../../src/chart.ts";
import { copyChart } from "../../src/copy-chart.ts";
import type { CopyRow } from "../../src/copy-chart.ts";
import type { MachineRow } from "../../src/machine-chart.ts";
import {
  applicationId,
  databaseFile,
  open,
  transaction,
} from "../../src/platform/sqlite.ts";
import type {
  Begin,
  Interface,
  Lease,
  Operation,
  OperationOn,
  BuildRow,
  TemplateRow,
} from "../../src/store.ts";
import { freshBoot } from "../chart-rows.ts";

const withStore = <A, E>(
  stateDir: string,
  use: (store: Interface) => Effect.Effect<A, E>
) =>
  Effect.flatMap(open({ stateDir }), use).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer)
  );

const opening = (stateDir: string) =>
  Effect.flip(open({ stateDir })).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer)
  );

const stateIn = Effect.map(scratch, (dir) => path.join(dir, "state"));

const row = (name: string, fields?: Partial<MachineRow>): MachineRow => ({
  name,
  instance: "0123456789abcdef0123456789abcdef",
  createdAt: DateTime.makeUnsafe("2026-10-04T12:00:00Z"),
  runtime: presets.smolvm.traits.runtime,
  base: "ubuntu",
  cpu: 1,
  ramMib: 1024,
  diskGib: 10,
  host: "linux",
  handle: undefined,
  endpoint: undefined,
  desired: "running",
  state: "making.due",
  prepared: false,
  error: undefined,
  resize: undefined,
  source: { kind: "base" },
  hostKey: undefined,
  undoneAt: undefined,
  labels: undefined,
  boots: 0,
  booting: false,
  unasked: undefined,
  ...fields,
});

const copy = (name: string, fields?: Partial<CopyRow>): CopyRow => ({
  name,
  instance: "fedcba9876543210fedcba9876543210",
  createdAt: DateTime.makeUnsafe("2026-10-04T13:00:00Z"),
  machine: "dev",
  host: "linux",
  handle: undefined,
  base: "ubuntu",
  cpu: 1,
  ramMib: 1024,
  diskGib: 10,
  state: "publishing.due",
  error: undefined,
  failedAt: undefined,
  build: name,
  builderInstance: "private-builder",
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
    leases: [{ resource: "machine", name, mode: "own" }],
    ...fields,
  };
};

const beginning = (store: Interface, wanted: Begin<OperationOn<"machine">>) =>
  store.advance("machine", wanted.name, (current) => ({
    next: current,
    begin: wanted,
    finish: false,
  }));

const beginningCopy = (store: Interface, wanted: Begin<OperationOn<"copy">>) =>
  store.advance("copy", wanted.name, (current) => ({
    next: current,
    begin: wanted,
    finish: false,
  }));

const finishing = (store: Interface, { resource, name }: Operation) =>
  store.advance(resource, name, (current) => ({ next: current, finish: true }));

const removing = (store: Interface, name: string) =>
  store.advance("machine", name, () => ({ next: "removed", finish: false }));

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

const Generated = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("begin"),
    subject: Schema.Literals(["machine", "copy"]),
    leases: Schema.Array(
      Schema.Struct({
        resource: Schema.Literals(["machine", "copy"]),
        name: Schema.Literals(["one", "two"]),
        mode: Schema.Literals(["own", "share"]),
      })
    ).check(Schema.isMaxLength(3)),
  }),
  Schema.Struct({ action: Schema.Literal("finish") }),
]);

const holds = (wanted: Lease, held: readonly Lease[]): boolean =>
  held.every(
    (lease) =>
      lease.resource !== wanted.resource ||
      lease.name !== wanted.name ||
      (lease.mode === "share" && wanted.mode === "share")
  );

layer(NodeServices.layer)((it) => {
  it.effect(
    "machine rows round-trip whole, and a reopened database keeps them",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const rows = [
          row("dev", {
            runtime: presets.tart.traits.runtime,
            handle: Handle.make("dev-handle"),
            endpoint: { host: "127.0.0.1", port: 10_000 },
            hostKey: "ssh-ed25519 AAAA",
            state: "made.failed",
            prepared: true,
            desired: "stopped",
            error: new Internal({ message: "sshd didn't start" }),
            resize: { cpu: 2, ramMib: 1024, diskGib: 20 },
            source: {
              kind: "copy",
              name: "built-0123456789abcdef",
              template: "web@1",
            },
          }),
          row("copy", {
            createdAt: DateTime.makeUnsafe("2026-10-04T12:01:00Z"),
            state: "undone",
            undoneAt: DateTime.makeUnsafe("2026-10-04T12:02:00Z"),
          }),
        ];

        yield* withStore(stateDir, (store) =>
          Effect.forEach(rows, store.insertMachine, { discard: true })
        );

        const [listed, one] = yield* withStore(stateDir, (store) =>
          Effect.all([store.machines, store.findMachine("copy")])
        );

        expect(listed).toStrictEqual(rows);
        expect(Option.getOrUndefined(one)).toStrictEqual(rows[1]);
      })
  );

  it.effect(
    "what a restart needs survives a reopen: leases, sequence numbers, a host's boot, copies",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const snap = copy("snap", { state: "ready" });

        const held = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(row("dev"));
            yield* store.insertCopy(snap);
            yield* store.recordBoot("linux", "boot-1");

            return yield* begun(store, operation("dev"));
          })
        );

        const [operations, conflict, later, boot, copies, machine] =
          yield* withStore(stateDir, (store) =>
            Effect.gen(function* () {
              yield* store.insertMachine(row("other"));

              return [
                yield* store.operationOn("machine", "dev"),
                yield* beginning(store, operation("dev")),
                yield* begun(store, operation("other")),
                yield* store.hostBoot("linux"),
                yield* store.copies,
                yield* found(store, "dev"),
              ] as const;
            })
          );

        expect(operations).toStrictEqual(Option.some(held));
        expect(conflict).toStrictEqual({ at: "busy", by: held });
        expect(later.sequence).toBeGreaterThan(held.sequence);
        expect(boot).toStrictEqual(Option.some("boot-1"));
        expect(copies).toStrictEqual([snap]);
        expect(machine).toStrictEqual(row("dev"));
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
        ]);
      })
  );

  for (const id of [0, 0x63_62_78_75]) {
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

  it.effect("a taken machine name is Conflict and writes nothing", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;
      const first = row("dev");

      const [name, rows] = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.insertMachine(first);

          return [
            yield* Effect.flip(
              store.insertMachine(row("dev", { base: "other" }))
            ),
            yield* store.machines,
          ] as const;
        })
      );

      expect(name).toStrictEqual(
        new Conflict({ message: "machine dev exists", id: "dev" })
      );
      expect(rows).toStrictEqual([first]);
    })
  );

  it.effect(
    "machines on one host may hold any endpoint, which their host gives them, and a removed row frees its name",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const endpoint = { host: "127.0.0.1", port: 10_000 };

        const rows = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(row("one", { endpoint }));
            yield* store.insertMachine(row("two", { endpoint }));
            yield* store.insertMachine(row("dev", { endpoint }));
            yield* removing(store, "dev");
            yield* store.insertMachine(row("dev", { endpoint }));
            yield* store.insertMachine(row("gone"));
            yield* removing(store, "gone");
            yield* removing(store, "gone");

            return yield* store.machines;
          })
        );

        expect(rows.map(({ name }) => name).toSorted()).toStrictEqual([
          "dev",
          "one",
          "two",
        ]);
      })
  );

  it.effect(
    "a create replaces a row left undone, and only that: one still making is Conflict",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const undone = row("failed", {
          state: "undone",
          error: new Internal({ message: "setup failed" }),
          undoneAt: DateTime.makeUnsafe("2026-10-04T12:02:00Z"),
        });

        const fresh = row("failed", { instance: "ffff" });

        const [replaced, refused] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(undone);
            yield* store.insertMachine(fresh);

            return [
              yield* found(store, "failed"),
              yield* Effect.flip(store.insertMachine(row("failed"))),
            ] as const;
          })
        );

        expect(replaced).toStrictEqual(fresh);
        expect(refused._tag).toBe("Conflict");
      })
  );

  it.effect(
    "advance writes the row decide answers, and only it, and a key set to undefined clears its column; the row it was given writes nothing; no row answers absent",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const before = row("dev", {
          hostKey: "key",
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
                    endpoint: { host: "127.0.0.1", port: 10_000 },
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
          state: "made.settled",
          endpoint: { host: "127.0.0.1", port: 10_000 },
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
        base: "macos",
        cpu: 8,
        ramMib: 2048,
        diskGib: 40,
        host: "mac",
        handle: Handle.make("abcd-handle"),
        endpoint: { host: "127.0.0.1", port: 10_001 },
        desired: "stopped",
        state: "undoing.held",
        prepared: true,
        error: new NotFound({ message: "no copy snap", id: "snap" }),
        resize: sizeClasses.large,
        source: { kind: "copy", name: "snap", template: "web@2" },
        hostKey: "key",
        undoneAt: DateTime.makeUnsafe("2026-10-04T12:02:00Z"),
      } as const;

      const written = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.insertMachine(row("dev"));
          yield* store.advance("machine", "dev", (given) => ({
            next: { ...given, ...fields },
            finish: false,
          }));

          return yield* found(store, "dev");
        })
      );

      expect(written).toStrictEqual(row("dev", fields));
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
            yield* store.insertCopy(copy("snap"));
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

  it.effect.prop(
    "a begin takes every lease of an operation or none, against what the operations in flight hold, and one refused writes nothing",
    [
      Arbitrary.array(Arbitrary.schema(Generated), {
        minLength: 1,
        maxLength: 30,
      }),
    ],
    ([script]) =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* stateIn });

        yield* store.insertMachine(row("subject"));
        yield* store.insertCopy(copy("subject"));

        for (const name of ["one", "two"]) {
          yield* store.insertMachine(row(name));
          yield* store.insertCopy(copy(name));
        }

        let held: readonly Operation[] = [];
        let cpu = 1;
        let last = 0;

        for (const step of script) {
          if (step.action === "finish") {
            const [oldest, ...rest] = held;

            if (oldest !== undefined) {
              yield* finishing(store, oldest);
              held = rest;
            }
          } else {
            const onMachine = operation("subject", {
              leases: step.leases.map(({ resource, name, mode }) => ({
                resource,
                name,
                mode,
              })),
            });

            const wanted: Begin =
              step.subject === "machine"
                ? onMachine
                : { ...onMachine, resource: "copy", kind: "publish" };

            const by = held.find(
              ({ leases }) =>
                !step.leases.every((lease) => holds(lease, leases))
            );

            const answered =
              wanted.resource === "machine"
                ? yield* store.advance("machine", "subject", (given) => ({
                    next: { ...given, cpu: given.cpu + 1 },
                    begin: wanted,
                    finish: false,
                  }))
                : yield* beginningCopy(store, wanted);

            if (by === undefined) {
              expect(answered.at).toBe("written");
              last += 1;
              cpu += step.subject === "machine" ? 1 : 0;
              held = [...held, { ...wanted, sequence: last }];
            } else {
              expect(answered).toStrictEqual({ at: "busy", by });
            }
          }

          for (const resource of ["machine", "copy"] as const) {
            expect(yield* store.operationOn(resource, "subject")).toStrictEqual(
              Option.fromUndefinedOr(
                held.find((op) => op.resource === resource)
              )
            );
          }

          expect((yield* found(store, "subject")).cpu).toBe(cpu);
        }
      }).pipe(Effect.scoped)
  );

  it.effect(
    "a begin writes its row with the lease, and neither when it is refused, and a write that fails takes the lease back",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const [taken, refused, after, none, broken, devs, others, thrown] =
          yield* withStore(stateDir, (store) =>
            Effect.gen(function* () {
              yield* store.insertMachine(row("dev"));
              yield* store.insertMachine(row("other"));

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
                  store.advance("machine", "other", (given) => ({
                    next: { ...given, cpu: 0.5 },
                    begin: operation("other"),
                    finish: false,
                  }))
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
          row("dev", { state: "made.stepping.starting", boots: 2 })
        );
        expect(none).toStrictEqual({ at: "absent" });
        expect(broken._tag).toBe("Internal");
        expect(Option.map(devs, ({ name }) => name)).toStrictEqual(
          Option.some("dev")
        );
        expect(others).toStrictEqual(Option.none());
        expect(thrown.message).toContain("a chart threw");
      })
  );

  it.effect(
    "a begin that shares a row that is gone is decided again with that lease, and one that still begins writes nothing",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const source = {
          resource: "copy",
          name: "snap",
          mode: "share",
        } as const;

        const [told, refused, stubborn, after, held] = yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              yield* store.insertMachine(row("dev"));
              yield* store.insertMachine(row("other"));

              let seen: Lease | undefined;

              const answer = yield* store.advance(
                "machine",
                "dev",
                (given, _op, gone) => {
                  seen = gone;

                  return gone === undefined
                    ? {
                        next: given,
                        begin: operation("dev", {
                          kind: "make",
                          leases: [...operation("dev").leases, source],
                        }),
                        finish: false,
                      }
                    : { next: { ...given, cpu: 7 }, finish: false };
                }
              );

              const failed = yield* Effect.flip(
                store.advance("machine", "other", (given) => ({
                  next: { ...given, cpu: 9 },
                  begin: operation("other", {
                    kind: "make",
                    leases: [...operation("other").leases, source],
                  }),
                  finish: false,
                }))
              );

              return [
                seen,
                answer,
                failed,
                [yield* found(store, "dev"), yield* found(store, "other")],
                [
                  yield* store.operationOn("machine", "dev"),
                  yield* store.operationOn("machine", "other"),
                ],
              ] as const;
            })
        );

        expect(told).toStrictEqual(source);
        expect(refused.at).toBe("written");
        expect(stubborn._tag).toBe("Internal");
        expect(after.map(({ cpu }) => cpu)).toStrictEqual([
          7,
          row("other").cpu,
        ]);
        expect(held).toStrictEqual([Option.none(), Option.none()]);
      })
  );

  it.effect(
    "operationOn reads the oldest operation of a resource, and of no other",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const [first, read, of, none] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(row("dev"));
            yield* store.insertMachine(row("other"));

            const start = yield* begun(store, operation("dev"));

            yield* beginning(
              store,
              operation("dev", {
                leases: [{ resource: "machine", name: "other", mode: "share" }],
              })
            );

            return [
              start,
              yield* store.operationOn("machine", "dev"),
              yield* store.operationOn("copy", "dev"),
              yield* store.operationOn("machine", "other"),
            ] as const;
          })
        );

        expect(read).toStrictEqual(Option.some(first));
        expect(of).toStrictEqual(Option.none());
        expect(none).toStrictEqual(Option.none());
      })
  );

  it.effect("a finish frees the leases and writes the row, in one write", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;
      const endpoint = { host: "127.0.0.1", port: 10_000 };

      const [operations, after, again] = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.insertMachine(row("dev", { endpoint }));
          yield* beginning(store, operation("dev"));
          yield* store.advance("machine", "dev", (given) => ({
            next: { ...given, state: "made.observing", prepared: true },
            finish: true,
          }));

          return [
            yield* store.operationOn("machine", "dev"),
            yield* found(store, "dev"),
            yield* beginning(store, operation("dev")),
          ] as const;
        })
      );

      expect(operations).toStrictEqual(Option.none());
      expect(after).toStrictEqual(
        row("dev", { endpoint, state: "made.observing", prepared: true })
      );
      expect(again.at).toBe("written");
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

              const written = yield* store.watch("machine", "dev");
              const heard = yield* Effect.forkChild(written);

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
    "a resize leaves the row when it begins, and its operation keeps it through a restart",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const left = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(
              row("dev", { resize: sizeClasses.small })
            );
            yield* store.advance("machine", "dev", (given) => ({
              next: { ...given, resize: undefined },
              begin: {
                ...operation("dev"),
                kind: "resize",
                to: sizeClasses.small,
              },
              finish: false,
            }));

            return yield* found(store, "dev");
          })
        );

        const resizing = yield* withStore(stateDir, (store) =>
          store.operationOn("machine", "dev")
        );

        expect(left.resize).toBeUndefined();
        expect(Option.getOrUndefined(resizing)).toMatchObject({
          kind: "resize",
          to: sizeClasses.small,
        });
      })
  );

  it.effect(
    "a machine goes with its operation, a copy with its own, and a kept row stays as it is",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const [machines, copies, operations] = yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              yield* store.insertMachine(row("dev"));
              yield* store.insertMachine(row("kept"));
              yield* store.insertCopy(copy("snap"));

              yield* beginning(store, operation("dev"));

              const keeping = yield* begun(store, operation("kept"));

              yield* beginningCopy(store, {
                ...operation("snap", {
                  leases: [{ resource: "copy", name: "snap", mode: "own" }],
                }),
                resource: "copy",
                kind: "deleteCopy",
              });

              yield* store.advance("machine", "dev", () => ({
                next: "removed",
                finish: true,
              }));
              yield* finishing(store, keeping);
              yield* store.advance("copy", "snap", () => ({
                next: "removed",
                finish: true,
              }));

              return [
                yield* store.machines,
                yield* store.copies,
                [
                  yield* store.operationOn("machine", "dev"),
                  yield* store.operationOn("machine", "kept"),
                  yield* store.operationOn("copy", "snap"),
                ],
              ] as const;
            })
        );

        expect(machines).toStrictEqual([row("kept")]);
        expect(copies).toStrictEqual([]);
        expect(operations).toStrictEqual([
          Option.none(),
          Option.none(),
          Option.none(),
        ]);
      })
  );

  it.effect(
    "a publication's end is decided from the row as it stands, so a delete asked meanwhile stands",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const [kept, written] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            const told = advancing(store, copyChart);

            yield* store.insertMachine(row(copy("snap").machine));
            yield* Effect.forEach(
              ["deleted", "snap"],
              (name) =>
                Effect.andThen(
                  store.insertCopy(copy(name)),
                  told(name, {
                    type: "read",
                    boot: freshBoot("boot-1"),
                    id: name,
                    at: DateTime.makeUnsafe(0),
                  })
                ),
              { discard: true }
            );

            yield* told("deleted", { type: "delete" });
            yield* Effect.forEach(
              ["deleted", "snap"],
              (name) =>
                told(name, {
                  type: "reported",
                  status: "done",
                  at: DateTime.makeUnsafe(0),
                }),
              { discard: true }
            );

            return [
              yield* store.findCopy("deleted"),
              yield* store.findCopy("snap"),
            ] as const;
          })
        );

        expect(Option.getOrThrow(kept).state).toBe("deleting.due");
        expect(Option.getOrThrow(written).state).toBe("ready");
      })
  );

  it.effect(
    "expire takes undone machines and failed copies from before the time it is given, and nothing else",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const before = DateTime.makeUnsafe("2026-10-05T00:00:00Z");
        const earlier = DateTime.makeUnsafe("2026-10-04T23:59:59Z");
        const error = new Internal({ message: "failed" });

        const failedRow = (name: string, undoneAt: DateTime.Utc) =>
          row(name, { state: "undone", error, undoneAt });

        const failedCopy = (name: string, failedAt: DateTime.Utc) =>
          copy(name, { state: "failed", error, failedAt });

        const [machines, copies] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.insertMachine(failedRow("old", earlier));
            yield* store.insertMachine(failedRow("at", before));
            yield* store.insertMachine(row("live", { state: "made.failed" }));
            yield* store.insertCopy(failedCopy("old", earlier));
            yield* store.insertCopy(failedCopy("at", before));
            yield* store.insertCopy(copy("ready", { state: "ready" }));
            yield* store.expire(before);

            return [
              (yield* store.machines).map(({ name }) => name),
              (yield* store.copies).map(({ name }) => name),
            ] as const;
          })
        );

        expect(machines.toSorted()).toStrictEqual(["at", "live"]);
        expect(copies.toSorted()).toStrictEqual(["at", "ready"]);
      })
  );

  it.effect("a copy survives every leaf and is unique per build and host", () =>
    Effect.gen(function* () {
      const stateDir = yield* stateIn;
      const failedAt = DateTime.makeUnsafe("2026-10-04T14:00:00Z");
      const error = new Internal({ message: "ENOSPC" });

      const rows = copyChart.leaves.map((state) =>
        copy(state, {
          state,
          ...(state === "failed" ? { error, failedAt } : {}),
          ...(state.startsWith("discarding") ? { error } : {}),
        })
      );

      const store = yield* open({ stateDir });
      yield* Effect.forEach(rows, store.insertCopy, { discard: true });
      const listed = yield* store.copies;
      expect(
        listed.toSorted((a, b) => a.name.localeCompare(b.name))
      ).toStrictEqual(rows.toSorted((a, b) => a.name.localeCompare(b.name)));
      const second = copy("second", { build: "ready", host: "other" });
      yield* store.insertCopy(second);
      yield* Effect.flip(
        store.insertCopy(copy("duplicate", { build: "ready" }))
      );
      expect(yield* store.findBuildCopy("ready", "other")).toStrictEqual(
        Option.some(second)
      );
      expect(yield* store.findCopy("duplicate")).toStrictEqual(Option.none());
    })
  );

  it.effect(
    "a copy's advance writes only that copy, and clears with undefined",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;
        const failedAt = DateTime.makeUnsafe("2026-10-04T14:00:00Z");
        const error = new Internal({ message: "EBUSY" });

        const [failed, cleared, other, none] = yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              yield* store.insertCopy(copy("snap"));
              yield* store.insertCopy(copy("other"));
              yield* store.advance("copy", "snap", (given) => ({
                next: { ...given, state: "failed", error, failedAt },
                finish: false,
              }));

              const first = yield* store.findCopy("snap");

              yield* store.advance("copy", "snap", (given) => ({
                next: {
                  ...given,
                  state: "deleting.due",
                  error: undefined,
                  failedAt: undefined,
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
          Option.some(copy("snap", { state: "failed", error, failedAt }))
        );
        expect(cleared).toStrictEqual(
          Option.some(copy("snap", { state: "deleting.due" }))
        );
        expect(other).toStrictEqual(Option.some(copy("other")));
        expect(none).toStrictEqual({ at: "absent" });
      })
  );

  it.effect(
    "a host's boot reads none until recorded, and the last one recorded after",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const [before, first, second, other] = yield* withStore(
          stateDir,
          (store) =>
            Effect.gen(function* () {
              const unknown = yield* store.hostBoot("linux");

              yield* store.recordBoot("linux", "boot-1");

              const one = yield* store.hostBoot("linux");

              yield* store.recordBoot("linux", "boot-2");

              return [
                unknown,
                one,
                yield* store.hostBoot("linux"),
                yield* store.hostBoot("mac"),
              ] as const;
            })
        );

        expect(before).toStrictEqual(Option.none());
        expect(first).toStrictEqual(Option.some("boot-1"));
        expect(second).toStrictEqual(Option.some("boot-2"));
        expect(other).toStrictEqual(Option.none());
      })
  );

  it.effect(
    "a template's row and its builds round-trip through a reopen, a change writes what it decides or nothing, and a removal takes its builds",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* stateIn;

        const ready: BuildRow = {
          number: 1,
          createdAt: DateTime.makeUnsafe("2026-10-04T12:00:00Z"),
          phase: "ready",
          error: undefined,
          host: "linux",
          builder: "building-0123456789abcdef",
          base: "ubuntu",
          cpu: 2,
          ramMib: 4096,
          diskGib: 20,
          setupTimeoutSeconds: 600,
        };

        const failed: BuildRow = {
          number: 2,
          createdAt: DateTime.makeUnsafe("2026-10-04T12:05:00Z"),
          phase: "failed",
          error: new Internal({ message: "setup exited 3" }),
          host: "linux",
          builder: undefined,
          base: "debian",
          cpu: 1,
          ramMib: 1024,
          diskGib: 10,
          setupTimeoutSeconds: undefined,
        };

        const web: TemplateRow = {
          name: "web",
          createdAt: DateTime.makeUnsafe("2026-10-04T12:00:00Z"),
          builds: [ready, failed],
        };

        const api: TemplateRow = {
          name: "api",
          createdAt: web.createdAt,
          builds: [ready],
        };

        const rebuilt: TemplateRow = {
          ...web,
          builds: [{ ...failed, number: 3 }],
        };

        const [refused, unchanged] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.advanceTemplate("web", () => Result.succeed(web));
            yield* store.advanceTemplate("api", () => Result.succeed(api));

            const conflict = yield* Effect.flip(
              store.advanceTemplate("web", () =>
                Result.fail(new Conflict({ message: "building", id: "web" }))
              )
            );

            return [conflict, yield* store.findTemplate("web")] as const;
          })
        );

        const [reopened, removed] = yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            const read = yield* store.templates;

            yield* store.advanceTemplate("web", () =>
              Result.succeed("removed")
            );
            yield* store.advanceTemplate("web", () => Result.succeed(rebuilt));

            return [read, yield* store.templates] as const;
          })
        );

        expect(refused).toStrictEqual(
          new Conflict({ message: "building", id: "web" })
        );
        expect(unchanged).toStrictEqual(Option.some(web));
        expect(reopened).toStrictEqual([api, web]);
        expect(removed).toStrictEqual([api, rebuilt]);
      })
  );
});
