import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

import {
  Conflict,
  Internal,
  HostError,
  NotFound,
  SnapshotOperation,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Snapshot } from "@gjermundgaraba/clankerbox-sdk";
import {
  Latch,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Record,
  Result,
  Schema,
} from "effect";
import type { Scope } from "effect";

import { applied } from "../chart.ts";
import { copyChart } from "../copy-chart.ts";
import { machineChart } from "../machine-chart.ts";
import {
  CannotStart,
  CopyFacts,
  Facts,
  Operation,
  Operations,
  Resize,
  Store,
} from "../store.ts";
import type {
  Advanced,
  Begin,
  Decision,
  Interface,
  OperationOn,
  Rows,
  Lease,
  Watched,
} from "../store.ts";

export const databaseFile = "server.db";

export const applicationId = 0x63_62_78_77;

const schema = `CREATE TABLE machines (
    name TEXT PRIMARY KEY,
    instance TEXT NOT NULL,
    created_at TEXT NOT NULL,
    origin TEXT NOT NULL,
    platform TEXT NOT NULL,
    cpu INTEGER NOT NULL,
    memory_mib INTEGER NOT NULL,
    disk_gib INTEGER NOT NULL,
    host TEXT NOT NULL,
    handle TEXT,
    endpoint TEXT,
    desired TEXT NOT NULL,
    state TEXT NOT NULL,
    prepared INTEGER NOT NULL,
    error TEXT,
    resize TEXT,
    source TEXT NOT NULL,
    owner TEXT UNIQUE REFERENCES snapshot_operations(id),
    host_key TEXT,
    undone_at TEXT,
    labels TEXT,
    runtime TEXT NOT NULL,
    boots INTEGER NOT NULL,
    booting INTEGER NOT NULL,
    unasked TEXT
  ) STRICT;
  CREATE TABLE copies (
    name TEXT PRIMARY KEY,
    instance TEXT NOT NULL,
    created_at TEXT NOT NULL,
    machine TEXT NOT NULL,
    host TEXT NOT NULL,
    origin TEXT NOT NULL,
    platform TEXT NOT NULL,
    cpu INTEGER NOT NULL,
    memory_mib INTEGER NOT NULL,
    disk_gib INTEGER NOT NULL,
    state TEXT NOT NULL,
    error TEXT,
    builder_instance TEXT NOT NULL,
    build TEXT NOT NULL UNIQUE REFERENCES snapshot_operations(id),
    handle TEXT
  ) STRICT;
  CREATE TABLE snapshot_operations(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('building','failed','published')),
    error TEXT
  ) STRICT;
  CREATE INDEX building ON snapshot_operations(id) WHERE status='building';
  CREATE TABLE snapshot_names(
    name TEXT PRIMARY KEY,
    current TEXT UNIQUE REFERENCES copies(name),
    writer TEXT UNIQUE REFERENCES snapshot_operations(id),
    CHECK (current IS NOT NULL OR writer IS NOT NULL)
  ) STRICT;
  CREATE TABLE pins(
    machine TEXT PRIMARY KEY REFERENCES machines(name) ON DELETE CASCADE,
    copy TEXT NOT NULL REFERENCES copies(name)
  ) STRICT;
  CREATE INDEX pinned ON pins(copy);
  CREATE TABLE retirements(
    build TEXT PRIMARY KEY REFERENCES copies(build) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE operations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    resource TEXT NOT NULL,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    boot TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    leases TEXT NOT NULL,
    "to" TEXT
  ) STRICT;
  CREATE TABLE hosts (
    id TEXT PRIMARY KEY,
    boot TEXT NOT NULL
  ) STRICT;
  CREATE TABLE sequence (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    last INTEGER NOT NULL
  ) STRICT;
  INSERT INTO sequence (one, last) VALUES (1, 0);`;

const isSqliteError = (
  cause: unknown
): cause is Error & { readonly errcode: number } =>
  cause instanceof Error &&
  "errcode" in cause &&
  typeof cause.errcode === "number";

// https://www.sqlite.org/rescode.html#busy
const sqliteBusy = 5;

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const sql = <A>(what: string, run: () => A): Effect.Effect<A, Internal> =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new Internal({ message: `state database: ${what}: ${describe(cause)}` }),
  });

export const transaction = <A>(
  db: DatabaseSync,
  what: string,
  body: () => A
): Effect.Effect<A, Internal> =>
  sql(what, () => {
    db.exec("BEGIN IMMEDIATE");

    try {
      const result = body();

      db.exec("COMMIT");

      return result;
    } catch (error) {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }

      throw error;
    }
  });

const lock = (
  db: DatabaseSync,
  stateDir: string
): Effect.Effect<void, CannotStart | Internal> =>
  Effect.try({
    try: () => {
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE");
      db.exec("COMMIT");
    },
    catch: (cause) =>
      isSqliteError(cause) && cause.errcode === sqliteBusy
        ? new CannotStart({
            message: `another control plane process holds state dir ${stateDir}`,
          })
        : new Internal({
            message: `couldn't lock state dir ${stateDir}: ${describe(cause)}`,
          }),
  });

const initialize = (
  db: DatabaseSync,
  file: string
): Effect.Effect<void, CannotStart | Internal> =>
  Effect.gen(function* () {
    const { id, empty } = yield* sql("read its header", () => ({
      id: db.prepare("PRAGMA application_id").get()?.["application_id"],
      empty:
        db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined,
    }));

    if (id === applicationId) {
      return;
    }

    if (id !== 0 || !empty) {
      return yield* new CannotStart({
        message: `${file} isn't a control plane database this clankerbox reads: give it a new state dir`,
      });
    }

    yield* transaction(db, "initialize", () => {
      db.exec(schema);
      db.exec(`PRAGMA application_id = ${applicationId}`);
    });
  });

const snakeCase = (field: string): string =>
  field
    .replaceAll("iB", "ib")
    .replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);

const snakeColumns = <const Fields extends Schema.Struct.Fields>(
  fields: Fields
) =>
  Schema.Struct(fields).pipe(
    Schema.encodeKeys(Record.map(fields, (_, field) => snakeCase(field)))
  );

const StoredMachine = snakeColumns({
  ...Facts.fields,
  state: Schema.Literals(machineChart.leaves),
});

const StoredCopy = snakeColumns({
  ...CopyFacts.fields,
  state: Schema.Literals(copyChart.leaves),
});

const snapshotNameOf = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.String,
    current: Schema.NullOr(Schema.String),
    writer: Schema.NullOr(Schema.String),
  })
);

const errorColumn = Schema.fromJsonString(HostError);
const encodeError = Schema.encodeSync(errorColumn);

const decodeSnapshotOperation = Schema.decodeUnknownSync(
  snakeColumns({
    id: Schema.String,
    name: Schema.String,
    createdAt: Schema.DateTimeUtcFromString,
    status: SnapshotOperation.fields.status,
    error: Schema.NullOr(errorColumn),
  })
);

const idOf = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const decodeBoot = Schema.decodeUnknownSync(
  Schema.Struct({ boot: Schema.String })
);

const insertInto = (
  table: string,
  { fields }: { readonly fields: object }
): string => {
  const names = Object.keys(fields);
  const columns = names.map((name) => `"${name}"`).join(", ");
  const values = names.map((name) => `$${name}`).join(", ");

  return `INSERT INTO ${table} (${columns}) VALUES (${values})`;
};

const updateIn = (
  table: string,
  { fields }: { readonly fields: object }
): string => {
  const set = Object.keys(fields)
    .filter((name) => name !== "name")
    .map((name) => `"${name}" = $${name}`);

  return `UPDATE ${table} SET ${set.join(", ")} WHERE name = $name`;
};

const rowOf = Schema.decodeUnknownSync(StoredMachine);

const copyOf = Schema.decodeUnknownSync(StoredCopy);

const operationOf = Schema.decodeUnknownSync(Operation);

const machineOperationOf = Schema.decodeUnknownSync(Operations.machine);

const copyOperationOf = Schema.decodeUnknownSync(Operations.copy);

const machineColumns = Schema.encodeSync(StoredMachine);

const copyColumns = Schema.encodeSync(StoredCopy);

const operationColumns = Schema.encodeSync(Operation);

interface Table<R, O> {
  readonly select: StatementSync;
  readonly update: (row: R) => void;
  readonly remove: StatementSync;
  readonly decoded: (raw: unknown) => R;

  readonly operation: (raw: unknown) => O;
}

type Tables = {
  readonly [K in Lease["resource"]]: Table<Rows[K], OperationOn<K>>;
};

const taken = (resource: Lease["resource"], name: string) =>
  new Conflict({ message: `${resource} ${name} exists`, id: name });

const conflicting = (wanted: Lease, held: Lease): boolean =>
  wanted.resource === held.resource &&
  wanted.name === held.name &&
  (wanted.mode === "own" || held.mode === "own");

export interface Owner {
  readonly stateDir: string;
}

export const open = (
  owner: Owner
): Effect.Effect<
  Interface,
  CannotStart | Internal,
  FileSystem.FileSystem | Scope.Scope
> =>
  Effect.gen(function* () {
    const { stateDir } = owner;
    const fs = yield* FileSystem.FileSystem;
    const file = `${stateDir}/${databaseFile}`;

    yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 }).pipe(
      Effect.mapError(
        (error) =>
          new Internal({
            message: `couldn't create state dir ${stateDir}: ${error.message}`,
          })
      )
    );

    const db = yield* Effect.acquireRelease(
      sql(`open ${file}`, () => new DatabaseSync(file, { timeout: 0 })),
      (opened) =>
        Effect.sync(() => {
          opened.close();
        })
    );

    yield* lock(db, stateDir);
    yield* initialize(db, file);

    const prepare = (statement: string) =>
      Effect.try({
        try: () => db.prepare(statement),
        catch: (cause) =>
          new CannotStart({
            message: `${file} has tables this clankerbox can't read: ${describe(cause)}`,
          }),
      });

    const selectMachines = yield* prepare(
      "SELECT * FROM machines ORDER BY created_at, name"
    );

    const selectMachine = yield* prepare(
      "SELECT * FROM machines WHERE name = ?"
    );

    const insertMachine = yield* prepare(
      insertInto("machines", StoredMachine.from)
    );

    const updateMachine = yield* prepare(
      updateIn("machines", StoredMachine.from)
    );

    const deleteMachine = yield* prepare("DELETE FROM machines WHERE name = ?");

    const deleteExpired = yield* prepare(
      "DELETE FROM machines WHERE undone_at < ? AND owner IS NULL"
    );

    const selectCopies = yield* prepare(
      "SELECT * FROM copies ORDER BY created_at, name"
    );

    const selectCopy = yield* prepare("SELECT * FROM copies WHERE name = ?");

    const selectOutput = yield* prepare("SELECT * FROM copies WHERE build=?");

    const selectBuilder = yield* prepare(
      "SELECT * FROM machines WHERE owner=?"
    );

    const insertCopy = yield* prepare(insertInto("copies", StoredCopy.from));

    const updateCopy = yield* prepare(updateIn("copies", StoredCopy.from));

    const deleteCopy = yield* prepare("DELETE FROM copies WHERE name = ?");

    const selectOperations = yield* prepare(
      "SELECT * FROM operations ORDER BY sequence"
    );

    const selectOperation = yield* prepare(
      "SELECT * FROM operations WHERE resource = ? AND name = ? ORDER BY sequence LIMIT 1"
    );

    const insertOperation = yield* prepare(insertInto("operations", Resize));

    const deleteOperation = yield* prepare(
      "DELETE FROM operations WHERE id = ?"
    );

    const raiseSequence = yield* prepare(
      "UPDATE sequence SET last = last + 1 RETURNING last"
    );

    const names = yield* prepare("SELECT * FROM snapshot_names ORDER BY name");

    const selectName = yield* prepare(
      "SELECT * FROM snapshot_names WHERE name=?"
    );

    const holdingName = yield* prepare(
      "SELECT 1 FROM snapshot_names WHERE writer = ?"
    );

    const selectJob = yield* prepare(
      "SELECT * FROM snapshot_operations WHERE id=?"
    );

    const insertJob = yield* prepare(
      "INSERT INTO snapshot_operations(id,name,created_at,status) VALUES(?,?,?,'building')"
    );

    const finishJob = yield* prepare(
      "UPDATE snapshot_operations SET status=?,error=? WHERE id=? AND status='building'"
    );

    const claim = yield* prepare(
      `INSERT INTO snapshot_names(name, writer) VALUES(?, ?)
       ON CONFLICT(name) DO UPDATE SET writer = excluded.writer`
    );

    const publish = yield* prepare(
      "UPDATE snapshot_names SET current=?,writer=NULL WHERE writer=?"
    );

    const dropName = yield* prepare("DELETE FROM snapshot_names WHERE name=?");

    const release = yield* prepare(
      "UPDATE snapshot_names SET writer=NULL WHERE writer=?"
    );

    const pin = yield* prepare("INSERT INTO pins(machine,copy) VALUES(?,?)");
    const unpin = yield* prepare("DELETE FROM pins WHERE machine=?");

    const retire = yield* prepare(
      "INSERT OR IGNORE INTO retirements(build) SELECT build FROM copies WHERE name=?"
    );

    const disposable = yield* prepare(
      `SELECT 1 FROM retirements WHERE build = ?
       AND NOT EXISTS (SELECT 1 FROM pins WHERE copy = ?)`
    );

    const selectPending = yield* prepare(
      `SELECT id FROM snapshot_operations WHERE status = 'building' AND id > ?
       UNION SELECT owner AS id FROM machines WHERE owner > ?
       UNION SELECT build AS id FROM retirements WHERE build > ?
       ORDER BY id LIMIT 32`
    );

    const selectBoot = yield* prepare("SELECT boot FROM hosts WHERE id = ?");

    const upsertBoot = yield* prepare(
      "INSERT INTO hosts (id, boot) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET boot = excluded.boot"
    );

    const holderOf = (wanted: readonly Lease[]): Operation | undefined =>
      selectOperations
        .all()
        .map((raw) => operationOf(raw))
        .find(({ leases }) =>
          wanted.some((lease) =>
            leases.some((held) => conflicting(lease, held))
          )
        );

    const begun = (operation: Begin) => {
      const { last } = Schema.decodeUnknownSync(
        Schema.Struct({ last: Schema.Int })
      )(raiseSequence.get());

      insertOperation.run(operationColumns({ ...operation, sequence: last }));
    };

    const tables: Tables = {
      machine: {
        select: selectMachine,
        update: (row) => {
          updateMachine.run(machineColumns(row));

          if (
            row.source.kind === "copy" &&
            (row.state === "undone" ||
              machineChart.stageOf(row.state) === "made")
          ) {
            unpin.run(row.name);
          }
        },
        remove: deleteMachine,
        decoded: rowOf,

        operation: machineOperationOf,
      },
      copy: {
        select: selectCopy,
        update: (row) => {
          updateCopy.run(copyColumns(row));
        },
        remove: deleteCopy,
        decoded: copyOf,

        operation: copyOperationOf,
      },
    };

    const written = yield* PubSub.unbounded<{
      readonly resource: Watched;
      readonly name: string;
    }>();

    const changed = yield* Latch.make();

    const told = (resource: Watched, name: string) =>
      Effect.andThen(
        changed.open,
        Effect.asVoid(PubSub.publish(written, { resource, name }))
      );

    const inserting = <A>(
      resource: Lease["resource"],
      name: string,
      run: () => Conflict | A
    ) =>
      transaction(db, `insert ${resource} ${name}`, run).pipe(
        Effect.flatMap((error) =>
          error instanceof Conflict
            ? Effect.fail(error)
            : Effect.as(told(resource, name), error)
        ),
        Effect.uninterruptible
      );

    interface Wrote<R> {
      readonly answer: Advanced<R>;
      readonly wrote: boolean;
    }

    const advanced = <R, O extends Operation>(
      resource: Lease["resource"],
      table: Table<R, O>,
      name: string,
      decide: (row: R, op: O | undefined, gone?: Lease) => Decision<R, O>
    ) =>
      transaction(db, `advance ${resource} ${name}`, (): Wrote<R> => {
        const raw = table.select.get(name);

        if (raw === undefined) {
          return { answer: { at: "absent" }, wrote: false };
        }

        const row = table.decoded(raw);
        const stored = selectOperation.get(resource, name);
        const op = stored === undefined ? undefined : table.operation(stored);
        const decided = decide(row, op);

        const gone = decided.begin?.leases.find(
          (lease) => tables[lease.resource].select.get(lease.name) === undefined
        );

        const { next, begin, finish } =
          gone === undefined ? decided : decide(row, op, gone);

        if (gone !== undefined && begin !== undefined) {
          throw new Error(
            `${resource} ${name} began ${begin.kind} on ${gone.resource} ${gone.name}, which is gone`
          );
        }

        if (begin !== undefined) {
          const by = holderOf(begin.leases);

          if (by !== undefined) {
            return { answer: { at: "busy", by }, wrote: false };
          }

          begun(begin);
        }

        if (finish && op !== undefined) {
          deleteOperation.run(op.id);
        }

        if (next === "removed") {
          table.remove.run(name);
        } else if (next !== row) {
          table.update(next);
        }

        const moved = next !== row;

        return {
          answer: { at: "written", next, moved },
          wrote: moved || begin !== undefined || (finish && op !== undefined),
        };
      }).pipe(
        Effect.tap(({ wrote }) => (wrote ? told(resource, name) : Effect.void)),
        Effect.map(({ answer }) => answer),
        Effect.uninterruptible
      );

    const named = (name: string) => {
      const raw = selectName.get(name);

      return raw === undefined ? undefined : snapshotNameOf(raw);
    };

    const snapshot = (raw: unknown): Snapshot => {
      const { name, current, writer } = snapshotNameOf(raw);
      const result = { name, ...(writer === null ? {} : { building: writer }) };

      const disk =
        current === null ? undefined : copyOf(selectCopy.get(current));

      if (disk?.state !== "ready") {
        return result;
      }

      const { createdAt, origin, platform, cpu, memoryMiB, diskGiB } = disk;

      return {
        ...result,
        current: { createdAt, origin, platform, cpu, memoryMiB, diskGiB },
      };
    };

    const work = (raw: unknown) => {
      const { error, ...job } = decodeSnapshotOperation(raw);
      const { id } = job;
      const made = selectBuilder.get(id);
      const saved = selectOutput.get(id);
      const builder = made === undefined ? undefined : rowOf(made);
      const output = saved === undefined ? undefined : copyOf(saved);

      const operation: SnapshotOperation = {
        ...job,
        ...(error === null ? {} : { error }),
        cleanupPending:
          job.status !== "building" &&
          (builder !== undefined ||
            (job.status === "failed" && output !== undefined)),
      };

      return {
        operation,
        builder,
        output,
        retire:
          output !== undefined && disposable.get(id, output.name) !== undefined,
      };
    };

    const findMachine = Effect.fn("Store.findMachine")((name: string) =>
      sql(`read ${name}`, () => {
        const row = selectMachine.get(name);

        return row === undefined ? Option.none() : Option.some(rowOf(row));
      })
    );

    const store: Interface = {
      watch: (resource, name) =>
        Effect.map(PubSub.subscribe(written), (writes) =>
          PubSub.take(writes).pipe(
            Effect.repeat({
              until: (write) =>
                write.resource === resource && write.name === name,
            }),
            Effect.asVoid
          )
        ),
      machines: sql("list machines", () =>
        selectMachines.all().map((raw) => rowOf(raw))
      ).pipe(Effect.withSpan("Store.machines")),
      findMachine,
      insertMachine: Effect.fn("Store.insertMachine")((row, read, target) =>
        inserting("machine", row.name, () => {
          if (selectMachine.get(row.name) !== undefined) {
            return taken("machine", row.name);
          }

          if (row.source.kind === "copy") {
            const { name } = row.origin;

            if (
              named(name)?.current !== row.source.name ||
              copyOf(selectCopy.get(row.source.name)).state !== "ready"
            ) {
              return new Conflict({
                id: name,
                message: `snapshot ${name} changed during placement; try again`,
              });
            }
          }

          const { next, begin: first } =
            read === undefined
              ? { next: row, begin: undefined }
              : applied(
                  machineChart,
                  row,
                  { ...read, type: "read" },
                  undefined
                );

          if (next === "removed") {
            throw new Error("create removed its machine");
          }

          if (first !== undefined && holderOf(first.leases) !== undefined) {
            return new Conflict({
              id: row.origin.name,
              message: "source is busy; try again",
            });
          }

          if (target !== undefined && row.owner !== undefined) {
            const writer = named(target)?.writer;

            if (writer !== undefined && writer !== null) {
              return new Conflict({
                id: target,
                message: `snapshot ${target} is building; follow operation ${writer} before rebuilding`,
              });
            }

            insertJob.run(row.owner, target, DateTime.formatIso(row.createdAt));
            claim.run(target, row.owner);
          }

          insertMachine.run(machineColumns(next));

          if (row.source.kind === "copy") {
            pin.run(row.name, row.source.name);
          }

          if (first !== undefined) {
            begun(first);
          }

          return next;
        })
      ),
      advance: (resource, name, decide) =>
        advanced(resource, tables[resource], name, decide).pipe(
          Effect.withSpan("Store.advance")
        ),
      expire: Effect.fn("Store.expire")((before) =>
        sql("expire failed machines", () => {
          deleteExpired.run(DateTime.formatIso(before));
        })
      ),
      copies: sql("list copies", () =>
        selectCopies.all().map((raw) => copyOf(raw))
      ).pipe(Effect.withSpan("Store.copies")),
      findCopy: Effect.fn("Store.findCopy")((name) =>
        sql(`read copy ${name}`, () => {
          const row = selectCopy.get(name);

          return row === undefined ? Option.none() : Option.some(copyOf(row));
        })
      ),
      insertCopy: Effect.fn("Store.insertCopy")((record) =>
        inserting("copy", record.name, () => {
          if (holdingName.get(record.build) === undefined) {
            return new Conflict({
              id: record.build,
              message: "publication revoked",
            });
          }

          if (
            selectCopy.get(record.name) !== undefined ||
            selectOutput.get(record.build) !== undefined
          ) {
            return taken("copy", record.name);
          }

          insertCopy.run(copyColumns(record));

          return undefined;
        })
      ),
      changed,
      snapshots: sql("list snapshots", () =>
        names.all().map((raw) => snapshot(raw))
      ),
      findSnapshot: (name) =>
        sql("read snapshot", () =>
          Option.map(Option.fromNullishOr(selectName.get(name)), (raw) =>
            snapshot(raw)
          )
        ),
      current: (name) =>
        sql("resolve snapshot", () => {
          const key = named(name)?.current;

          return key !== null && key !== undefined
            ? Option.some(copyOf(selectCopy.get(key)))
            : Option.none();
        }),
      findSnapshotOperation: (id) =>
        sql("read snapshot operation", () =>
          Option.map(
            Option.fromNullishOr(selectJob.get(id)),
            (raw) => work(raw).operation
          )
        ),
      pending: (after) =>
        sql("read pending snapshots", () =>
          selectPending
            .all(after, after, after)
            .map((raw) => work(selectJob.get(idOf(raw).id)))
        ),
      deleteSnapshot: (name) =>
        transaction(db, "delete snapshot", () => {
          const found = named(name);

          if (found === undefined) {
            return Result.fail(
              new NotFound({ id: name, message: `no snapshot ${name}` })
            );
          }

          const { current, writer } = found;
          dropName.run(name);

          if (current !== null) {
            retire.run(current);
          }

          if (writer !== null) {
            finishJob.run(
              "failed",
              encodeError(
                new Internal({ message: "snapshot deleted before publication" })
              ),
              writer
            );
            const output = selectOutput.get(writer);

            if (output !== undefined) {
              retire.run(copyOf(output).name);
            }
          }

          return Result.succeed(writer);
        }).pipe(
          Effect.flatMap(Effect.fromResult),
          Effect.flatMap((id) =>
            id === null ? changed.open : told("snapshotOperation", id)
          ),
          Effect.uninterruptible
        ),
      finishSnapshot: (id, error) =>
        transaction(db, "finish snapshot", () => {
          const { operation, output } = work(selectJob.get(id));
          const found = named(operation.name);

          if (found?.writer !== id) {
            return;
          }

          if (error === undefined) {
            if (output?.state !== "ready" || output.handle === undefined) {
              throw new Error("no confirmed snapshot");
            }

            publish.run(output.name, id);
            finishJob.run("published", null, id);

            if (found.current !== null) {
              retire.run(found.current);
            }
          } else {
            if (found.current === null) {
              dropName.run(found.name);
            } else {
              release.run(id);
            }

            finishJob.run("failed", encodeError(error), id);

            if (output !== undefined) {
              retire.run(output.name);
            }
          }
        }).pipe(
          Effect.andThen(told("snapshotOperation", id)),
          Effect.uninterruptible
        ),
      operationOn: (resource, name) =>
        sql(`read the operation on ${name}`, () => {
          const row = selectOperation.get(resource, name);

          return row === undefined
            ? Option.none()
            : Option.some(tables[resource].operation(row));
        }).pipe(Effect.withSpan("Store.operationOn")),
      hostBoot: Effect.fn("Store.hostBoot")((host) =>
        sql(`read host ${host}'s boot`, () => {
          const row = selectBoot.get(host);

          return row === undefined
            ? Option.none()
            : Option.some(decodeBoot(row).boot);
        })
      ),
      recordBoot: Effect.fn("Store.recordBoot")((host, boot) =>
        sql(`record host ${host}'s boot`, () => {
          upsertBoot.run(host, boot);
        })
      ),
    };

    return store;
  });

export const layer = (
  owner: Owner
): Layer.Layer<Store, CannotStart | Internal, FileSystem.FileSystem> =>
  Layer.effect(Store, open(owner));
