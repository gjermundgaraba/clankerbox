import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

import {
  Conflict,
  MachineOperation,
  Busy,
  MachineRefusal,
  actionsByName,
  located,
  Internal,
  HostError,
  HookCommands,
  NotFound,
  NotIdle,
  SnapshotOperation,
  Transfer,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Declared,
  Snapshot,
  SavedHooks,
  OperationEnv,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  Clock,
  Duration,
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
  Struct,
} from "effect";
import type { Scope } from "effect";

import { buildStep, previous, isBuild } from "../builds.ts";
import { applied } from "../chart.ts";
import {
  admission,
  commandOn,
  holdLost,
  outcomeOf,
  startupFor,
} from "../commands.ts";
import type { Checked, Intent } from "../commands.ts";
import { copyChart } from "../copy-chart.ts";
import type { MachineRow, Read } from "../machine-chart.ts";
import { machineChart } from "../machine-chart.ts";
import { eligible, stillNeeded } from "../placement.ts";
import type { ServerSettings } from "../settings.ts";
import {
  CannotStart,
  CommandHold,
  CopyFacts,
  Facts,
  notFound,
  Operation,
  Operations,
  Publication,
  Resize,
  Store,
} from "../store.ts";
import type {
  Advanced,
  Begin,
  BuildIdentity,
  CommandIdentity,
  Submission,
  Decision,
  Interface,
  OperationOn,
  Placement,
  Rows,
  Source,
  Subject,
  Watched,
} from "../store.ts";

export const databaseFile = "server.db";

const beforePublications = 0x63_62_78_84;
const beforeIdleWake = 0x63_62_78_85;
export const applicationId = 0x63_62_78_86;

const lifetimeSeconds = 180;
const holdLifetime = Duration.toMillis(Duration.seconds(lifetimeSeconds));
const receiptLifetime = Duration.toMillis(Duration.days(7));
const keyBytes = 32;
const expiryBatch = 32;
const idleBatch = 32;

const prune = (
  table: string,
  column: string
) => `CREATE TRIGGER prune_after_${table}
    AFTER DELETE ON ${table} WHEN OLD.${column} IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM receipts WHERE build=OLD.${column})
    BEGIN
      DELETE FROM snapshot_operations WHERE id=OLD.${column} AND status != 'building'
        AND NOT EXISTS(SELECT 1 FROM machines WHERE owner=OLD.${column})
        AND NOT EXISTS(SELECT 1 FROM copies WHERE build=OLD.${column});
      UPDATE snapshot_operations SET expires_at=NULL WHERE id=OLD.${column} AND expires_at IS NOT NULL;
    END;`;

const schema = `CREATE TABLE hook_sets (
    name TEXT PRIMARY KEY,
    definition TEXT NOT NULL
  ) STRICT;
  CREATE TABLE machines (
    name TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    instance TEXT NOT NULL,
    created_at TEXT NOT NULL,
    platform TEXT NOT NULL,
    cpu INTEGER NOT NULL,
    memory_mib INTEGER NOT NULL,
    disk_gib INTEGER NOT NULL,
    host TEXT NOT NULL,
    handle TEXT,
    desired TEXT NOT NULL,
    state TEXT NOT NULL,
    prepared INTEGER NOT NULL,
    error TEXT,
    resize TEXT,
    reserved_mib INTEGER,
    source TEXT NOT NULL,
    owner TEXT UNIQUE REFERENCES snapshot_operations(id),
    undone_at TEXT,
    labels TEXT,
    hooks TEXT REFERENCES hook_sets(name) CHECK(owner IS NULL OR hooks IS NULL),
    runtime TEXT NOT NULL,
    boots INTEGER NOT NULL,
    booting INTEGER NOT NULL,
    startup TEXT,
    idle_due INTEGER,
    unasked TEXT
  ) STRICT;
  CREATE INDEX idle_machines ON machines(idle_due,name)
    WHERE state='made.settled' AND desired='running' AND idle_due IS NOT NULL;
  CREATE INDEX machines_by_host ON machines(host);
  CREATE TABLE holds (
    id TEXT PRIMARY KEY,
    machine TEXT NOT NULL REFERENCES machines(name) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX machine_holds ON holds(machine,expires_at);
  CREATE INDEX hold_expiry ON holds(expires_at);
  CREATE TABLE command_holds (
    hold_id TEXT PRIMARY KEY,
    machine TEXT NOT NULL REFERENCES machines(name) ON DELETE CASCADE,
    instance TEXT NOT NULL,
    uid INTEGER NOT NULL,
    session TEXT NOT NULL,
    boot TEXT NOT NULL,
    pid INTEGER NOT NULL,
    birth TEXT NOT NULL,
    UNIQUE(machine,instance,uid,session)
  ) STRICT;
  CREATE TABLE selected_hooks (
    machine TEXT PRIMARY KEY REFERENCES machines(name) ON DELETE CASCADE,
    definition TEXT NOT NULL,
    stop_owner TEXT,
    remove_owner TEXT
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
    build TEXT NOT NULL UNIQUE REFERENCES snapshot_operations(id),
    handle TEXT
  ) STRICT;
  CREATE INDEX publishers ON copies(machine,name);
  CREATE TABLE snapshot_operations(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    effective TEXT,
    expires_at INTEGER,
    step TEXT NOT NULL DEFAULT 'make',
    status TEXT NOT NULL CHECK(status IN ('building','failed','published')),
    error TEXT
  ) STRICT;
  CREATE TABLE build_key(digest TEXT NOT NULL) STRICT;
  CREATE TABLE machine_commands(
    id TEXT PRIMARY KEY,
    machine TEXT NOT NULL,
    command TEXT NOT NULL,
    expects_env INTEGER NOT NULL,
    outcome TEXT,
    expires_at INTEGER,
    CHECK ((expires_at IS NULL) = (outcome IS NULL))
  ) STRICT;
  CREATE UNIQUE INDEX active_command ON machine_commands(machine) WHERE outcome IS NULL;
  CREATE INDEX command_expiry ON machine_commands(expires_at) WHERE expires_at IS NOT NULL;
  CREATE TABLE receipts(
    request_id TEXT PRIMARY KEY,
    original TEXT NOT NULL,
    build TEXT REFERENCES snapshot_operations(id),
    command TEXT UNIQUE REFERENCES machine_commands(id) ON DELETE CASCADE,
    saved_hooks TEXT,
    refused TEXT,
    expires_at INTEGER,
    CHECK ((build IS NOT NULL) + (command IS NOT NULL) + (saved_hooks IS NOT NULL) + (refused IS NOT NULL) = 1),
    CHECK ((saved_hooks IS NULL AND refused IS NULL) = (expires_at IS NULL))
  ) STRICT;
  CREATE INDEX receipts_for_build ON receipts(build);
  CREATE INDEX receipt_expiry ON receipts(expires_at) WHERE expires_at IS NOT NULL;
  CREATE INDEX expiring ON snapshot_operations(expires_at) WHERE expires_at IS NOT NULL;
  ${prune("receipts", "build")}
  ${prune("machines", "owner")}
  ${prune("copies", "build")}
  CREATE INDEX building ON snapshot_operations(id) WHERE status='building';
  CREATE UNIQUE INDEX writer ON snapshot_operations(name) WHERE status='building';
  CREATE TABLE snapshot_names(
    name TEXT PRIMARY KEY,
    current TEXT NOT NULL UNIQUE REFERENCES copies(name)
  ) STRICT;
  CREATE VIEW snapshots AS
    SELECT name, current,
      (SELECT id FROM snapshot_operations WHERE name=n.name AND status='building') AS writer
    FROM snapshot_names n
    UNION ALL
    SELECT name, NULL, id FROM snapshot_operations o
    WHERE status='building' AND NOT EXISTS (SELECT 1 FROM snapshot_names WHERE name=o.name);
  CREATE TABLE pins(
    machine TEXT PRIMARY KEY REFERENCES machines(name) ON DELETE CASCADE,
    copy TEXT NOT NULL REFERENCES copies(name)
  ) STRICT;
  CREATE INDEX pinned ON pins(copy);
  CREATE TABLE retirements(
    build TEXT PRIMARY KEY REFERENCES copies(build) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE operations (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    resource TEXT NOT NULL,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    boot TEXT NOT NULL,
    transfer TEXT,
    "to" TEXT
  ) STRICT;
  CREATE UNIQUE INDEX operation_on ON operations(resource,name);`;

const publicationSchema = `CREATE TABLE publications (
    endpoint_id TEXT PRIMARY KEY,
    machine TEXT NOT NULL REFERENCES machines(name) ON DELETE CASCADE,
    instance TEXT NOT NULL,
    guest_port INTEGER NOT NULL,
    port INTEGER UNIQUE,
    mode TEXT AS (CASE WHEN port IS NULL THEN 'http' ELSE 'tcp' END),
    UNIQUE(machine,instance,guest_port,mode)
  ) STRICT;
  CREATE TABLE tcp_cursor(port INTEGER NOT NULL) STRICT;
  INSERT INTO tcp_cursor VALUES(0);`;

const idleWakeSchema = `ALTER TABLE machines ADD COLUMN idle_stopped INTEGER NOT NULL DEFAULT 0;
  PRAGMA application_id = ${applicationId};`;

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

type AfterCommit = Array<() => unknown>;

export const transaction = <A>(
  db: DatabaseSync,
  what: string,
  body: (afterCommit: AfterCommit) => A
): Effect.Effect<A, Internal> =>
  sql(what, () => {
    db.exec("BEGIN IMMEDIATE");

    try {
      const pending: AfterCommit = [];
      const result = body(pending);

      db.exec("COMMIT");

      for (const apply of pending) {
        apply();
      }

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
  file: string,
  initKey: Effect.Effect<string, CannotStart>
): Effect.Effect<number, CannotStart | Internal> =>
  Effect.gen(function* () {
    const { id, empty } = yield* sql("read its header", () => ({
      id: db.prepare("PRAGMA application_id").get()?.["application_id"],
      empty:
        db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined,
    }));

    if (
      id === applicationId ||
      id === beforeIdleWake ||
      id === beforePublications
    ) {
      return id;
    }

    if (id !== 0 || !empty) {
      return yield* new CannotStart({
        message: `${file} isn't a control plane database this clankerbox reads: give it a new state dir`,
      });
    }

    const digest = yield* initKey;
    yield* transaction(db, "initialize", () => {
      db.exec(schema);
      db.prepare("INSERT INTO build_key VALUES(?)").run(digest);
      db.exec(publicationSchema);
      db.exec(idleWakeSchema);
    });

    return applicationId;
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

const peerOf = Schema.decodeUnknownSync(
  snakeColumns({
    ...Struct.pick(Facts.fields, [
      "name",
      "instance",
      "handle",
      "cpu",
      "memoryMiB",
      "reservedMiB",
      "diskGiB",
    ]),
    state: Schema.Literals(machineChart.leaves),
  })
);

const StoredCopy = snakeColumns({
  ...CopyFacts.fields,
  state: Schema.Literals(copyChart.leaves),
});

const diskOf = Schema.decodeUnknownSync(
  snakeColumns(
    Struct.pick(CopyFacts.fields, [
      "createdAt",
      "origin",
      "platform",
      "cpu",
      "memoryMiB",
      "diskGiB",
    ])
  )
);

const snapshotNameOf = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.String,
    current: Schema.NullOr(Schema.String),
    writer: Schema.NullOr(Schema.String),
  })
);

const snapshot = (raw: unknown): Snapshot => {
  const { name, current, writer } = snapshotNameOf(raw);

  return {
    name,
    ...(writer === null ? {} : { building: writer }),
    ...(current === null ? {} : { current: diskOf(raw) }),
  };
};

const hooksColumn = Schema.fromJsonString(HookCommands);
const decodeHooks = Schema.decodeUnknownSync(hooksColumn);
const encodeHooks = Schema.encodeSync(hooksColumn);

const startupOf = Schema.decodeUnknownSync(
  snakeColumns({
    id: Schema.String,
    definition: hooksColumn,
    expectsEnv: Schema.BooleanFromBit,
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
    step: SnapshotOperation.fields.step,
    error: Schema.NullOr(errorColumn),
  })
);

const refusalFor = <C extends MachineOperation["command"]>(
  command: C,
  error: MachineRefusal
): Declared<`${C}Machine`> =>
  Schema.decodeSync(Schema.Union(actionsByName[`${command}Machine`].error))(
    error
  );

const refusalColumn = Schema.fromJsonString(MachineRefusal);
const encodeRefusal = Schema.encodeSync(refusalColumn);

const decodeReceipt = Schema.decodeUnknownSync(
  snakeColumns({
    original: Schema.String,
    command: Schema.NullOr(Schema.String),
    build: Schema.NullOr(Schema.String),
    savedHooks: Schema.NullOr(Schema.String),
    refused: Schema.NullOr(refusalColumn),
  })
);

const publicationOf = Schema.decodeUnknownSync(Publication);

const commandHoldColumns = Schema.encodeSync(CommandHold);

const commandHoldOf = Schema.decodeUnknownSync(
  CommandHold.pipe(Schema.encodeKeys({ id: "machine", holdId: "hold_id" }))
);

const decodeCommand = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    command: MachineOperation.fields.command,
    machine: Schema.String,
    outcome: Schema.NullOr(Schema.fromJsonString(MachineOperation)),
  })
);

const encodeOutcome = Schema.encodeSync(
  Schema.fromJsonString(MachineOperation)
);

const idOf = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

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

const transferOf = Schema.decodeUnknownSync(
  Schema.NullOr(Schema.fromJsonString(Transfer))
);

const rowOf = Schema.decodeUnknownSync(StoredMachine);

const copyOf = Schema.decodeUnknownSync(StoredCopy);

const operationOf = Schema.decodeUnknownSync(Operation);

const machineOperationOf = Schema.decodeUnknownSync(Operations.machine);

const copyOperationOf = Schema.decodeUnknownSync(Operations.copy);

const machineColumns = Schema.encodeSync(StoredMachine);

const copyColumns = Schema.encodeSync(StoredCopy);

const encodeSizes = Schema.encodeSync(Resize.fields.to);

interface Table<R, O> {
  readonly select: StatementSync;
  readonly blocker: (row: R, begin: Begin) => ReturnType<StatementSync["get"]>;
  readonly update: (
    row: R,
    afterCommit: AfterCommit,
    begin?: Begin,
    prior?: R
  ) => R;
  readonly remove: (name: string, commit: AfterCommit) => void;
  readonly decoded: (raw: unknown) => R;

  readonly operation: (raw: unknown) => O;
}

type Tables = {
  readonly [K in Subject]: Table<Rows[K], OperationOn<K>>;
};

const placementConflict = (
  { host, source }: MachineRow,
  candidates: Placement["candidates"]
) =>
  eligible(candidates, host, source)
    ? undefined
    : new Conflict({
        id: host,
        message: `host ${host} changed during placement; try again`,
      });

export type Owner = Pick<ServerSettings, "stateDir" | "idleStopSeconds">;

export const open = (
  owner: Owner
): Effect.Effect<
  Interface,
  CannotStart | Internal,
  FileSystem.FileSystem | Scope.Scope
> =>
  Effect.gen(function* () {
    const { stateDir, idleStopSeconds = 1800 } = owner;
    const idleDelay = Duration.toMillis(Duration.seconds(idleStopSeconds));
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
    const keyFile = `${file}.key`;

    const keyFailure = () =>
      new CannotStart({
        message: `cannot use the build fingerprint key at ${
          keyFile
        }; restore the matching private key with the state database`,
      });

    const readKey = Effect.gen(function* () {
      const key = yield* fs.readFile(keyFile).pipe(Effect.mapError(keyFailure));

      if (key.byteLength !== keyBytes) {
        return yield* keyFailure();
      }

      return { key, digest: createHash("sha256").update(key).digest("hex") };
    });

    const format = yield* initialize(
      db,
      file,
      Effect.gen(function* () {
        if (!(yield* fs.exists(keyFile))) {
          yield* fs.writeFile(keyFile, randomBytes(keyBytes), {
            flag: "wx",
            mode: 0o600,
          });
        }

        return (yield* readKey).digest;
      }).pipe(Effect.mapError(keyFailure))
    );

    const clock = yield* Clock.Clock;

    const prepare = (statement: string) =>
      Effect.try({
        try: () => db.prepare(statement),
        catch: (cause) =>
          new CannotStart({
            message: `${file} has tables this clankerbox can't read: ${describe(cause)}`,
          }),
      });

    const selectPeers = yield* prepare(
      "SELECT name,instance,handle,cpu,memory_mib,reserved_mib,disk_gib,state FROM machines WHERE host=? AND name<>?"
    );

    const owners = yield* prepare(
      "SELECT host FROM machines UNION SELECT host FROM copies UNION SELECT host FROM operations"
    );

    const insertHold = yield* prepare(
      "INSERT INTO holds(id,machine,expires_at) VALUES(?,?,?)"
    );

    const extendHold = yield* prepare(
      "UPDATE holds SET expires_at=? WHERE id=? AND machine=? AND expires_at>?"
    );

    const liveHold = yield* prepare(
      "SELECT 1 FROM holds WHERE id=? AND machine=? AND expires_at>?"
    );

    const live = (name: string, holdId: string) =>
      liveHold.get(holdId, name, clock.currentTimeMillisUnsafe()) !== undefined;

    const heldMachine = yield* prepare(
      `SELECT 1 FROM holds WHERE machine=? AND expires_at>?
       UNION ALL SELECT 1 FROM command_holds WHERE machine=? AND instance=? LIMIT 1`
    );

    const inUse = ({ name, instance }: Pick<MachineRow, "name" | "instance">) =>
      heldMachine.get(name, clock.currentTimeMillisUnsafe(), name, instance) !==
      undefined;

    const insertCommandHold = yield* prepare(
      `INSERT INTO command_holds(hold_id,machine,instance,uid,session,boot,pid,birth)
       SELECT id,machine,$instance,$uid,$session,$boot,$pid,$birth
       FROM holds WHERE id=$holdId AND machine=$id AND expires_at>$now
       ON CONFLICT DO NOTHING`
    );

    const selectCommandHolds = yield* prepare(
      "SELECT * FROM command_holds WHERE hold_id>? ORDER BY hold_id LIMIT ?"
    );

    const selectCommandMachine = yield* prepare(
      `SELECT m.* FROM command_holds c
       JOIN machines m ON m.name=c.machine AND m.instance=c.instance
       WHERE c.hold_id=? AND c.machine=? AND c.instance=?`
    );

    const endCommand = yield* prepare(
      "DELETE FROM command_holds WHERE hold_id=? AND machine=? AND instance=?"
    );

    const revokeCommands = yield* prepare(
      "DELETE FROM command_holds WHERE machine=?"
    );

    const releaseHold = yield* prepare(
      "DELETE FROM holds WHERE id=? AND machine=?"
    );

    const revokeHolds = yield* prepare("DELETE FROM holds WHERE machine=?");

    const forgetHolds = yield* prepare(
      "DELETE FROM holds WHERE id IN (SELECT id FROM holds WHERE expires_at<=? ORDER BY expires_at LIMIT ?)"
    );

    const due = yield* prepare(
      `SELECT name FROM machines
       WHERE state='made.settled' AND desired='running' AND idle_due<=?
       ORDER BY idle_due,name LIMIT ?`
    );

    const forecast = yield* prepare(
      `UPDATE machines SET idle_due=CASE
        WHEN EXISTS(SELECT 1 FROM command_holds WHERE machine=machines.name AND instance=machines.instance)
          THEN NULL
        ELSE COALESCE((SELECT MAX(expires_at) FROM holds WHERE machine=$name AND expires_at>$now),$now)+$delay
       END
       WHERE name=$name AND owner IS NULL AND desired='running'
         AND state IN ('made.settled','made.checkingStart','made.checkingRetry')
         AND ($reset OR idle_due IS NULL)`
    );

    const schedule = (name: string, reset = true) =>
      forecast.run({
        name,
        now: clock.currentTimeMillisUnsafe(),
        delay: idleDelay,
        reset: reset ? 1 : 0,
      });

    const unschedule = yield* prepare(
      "UPDATE machines SET idle_due=NULL WHERE name=? AND idle_due IS NOT NULL"
    );

    const selectMachines = yield* prepare(
      "SELECT * FROM machines ORDER BY created_at, name"
    );

    const selectMachinesNamed = yield* prepare(
      "SELECT * FROM machines WHERE name IN (SELECT value FROM json_each(?))"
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

    const selectPublisher = yield* prepare(
      `SELECT * FROM operations WHERE sequence = (
         SELECT MIN(o.sequence) FROM copies c CROSS JOIN operations o
         ON o.resource='copy' AND o.name=c.name
         WHERE c.machine=? AND o.kind='publish'
       )`
    );

    const selectOperation = yield* prepare(
      "SELECT * FROM operations WHERE resource = ? AND name = ?"
    );

    const writeTransfer = yield* prepare(
      "UPDATE operations SET transfer=$sample WHERE id=$id AND transfer IS NOT $sample"
    );

    const transferring = (resource: Subject, name: string) => {
      const transfer = transferOf(
        selectOperation.get(resource, name)?.["transfer"] ?? null
      );

      return transfer === null ? {} : { transfer };
    };

    const insertOperation = yield* prepare(
      insertInto("operations", Resize.mapFields(Struct.omit(["sequence"])))
    );

    const deleteOperation = yield* prepare(
      "DELETE FROM operations WHERE id = ?"
    );

    const summaries = `SELECT s.name, s.writer, c.name AS current,
       c.created_at, c.origin, c.platform, c.cpu, c.memory_mib, c.disk_gib
       FROM snapshots s LEFT JOIN copies c ON c.name=s.current AND c.state='ready'`;

    const listSnapshots = yield* prepare(`${summaries} ORDER BY s.name`);
    const findSnapshot = yield* prepare(`${summaries} WHERE s.name=?`);

    const selectName = yield* prepare("SELECT * FROM snapshots WHERE name=?");

    const building = yield* prepare(
      "SELECT 1 FROM snapshot_operations WHERE id=? AND status='building'"
    );

    const selectJob = yield* prepare(
      "SELECT * FROM snapshot_operations WHERE id=?"
    );

    const insertJob = yield* prepare(
      "INSERT INTO snapshot_operations(id,name,created_at,effective,status) VALUES(?,?,?,?,'building')"
    );

    const selectReceipt = yield* prepare(
      `SELECT original,build,command,saved_hooks,refused FROM receipts WHERE request_id=?
       AND (expires_at IS NULL OR expires_at>?)`
    );

    const selectHooks = yield* prepare(
      "SELECT definition FROM hook_sets WHERE name=?"
    );

    const hookDefinition = (name: string | undefined) =>
      name === undefined
        ? undefined
        : Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.String))(
            selectHooks.get(name)?.["definition"]
          );

    const activateHooks = yield* prepare(
      `INSERT INTO selected_hooks(machine,definition) VALUES(?,?)
       ON CONFLICT(machine) DO UPDATE SET definition=excluded.definition,stop_owner=NULL,remove_owner=NULL`
    );

    const selectedDefinition = yield* prepare(
      "SELECT definition FROM selected_hooks WHERE machine=?"
    );

    const claimStop = yield* prepare(
      "UPDATE selected_hooks SET stop_owner=? WHERE machine=? AND stop_owner IS NULL"
    );

    const clearStop = yield* prepare(
      "UPDATE selected_hooks SET stop_owner=NULL WHERE machine=? AND stop_owner IS NOT NULL"
    );

    const claimRemove = yield* prepare(
      "UPDATE selected_hooks SET remove_owner=? WHERE machine=? AND remove_owner IS NULL"
    );

    const selectedHooks = yield* prepare(
      `SELECT h.definition, h.stop_owner, h.remove_owner, c.id, c.command, c.expects_env
       FROM selected_hooks h JOIN operations o ON o.id=? AND o.name=h.machine
       LEFT JOIN machine_commands c ON c.machine=h.machine AND c.outcome IS NULL
       WHERE h.machine=?`
    );

    const writeHooks = yield* prepare(
      `INSERT INTO hook_sets(name,definition) VALUES(?,?)
       ON CONFLICT(name) DO UPDATE SET definition=excluded.definition`
    );

    const hookReceipt = yield* prepare(
      "INSERT INTO receipts(request_id,original,saved_hooks,expires_at) VALUES(?,?,?,?)"
    );

    const refusalReceipt = yield* prepare(
      "INSERT INTO receipts(request_id,original,refused,expires_at) VALUES(?,?,?,?)"
    );

    const forgetReceipts = yield* prepare(
      `DELETE FROM receipts WHERE request_id IN (
         SELECT request_id FROM receipts WHERE expires_at<=? ORDER BY expires_at LIMIT ?
       )`
    );

    const selectCommand = yield* prepare(
      "SELECT * FROM machine_commands WHERE id=? AND (expires_at IS NULL OR expires_at>?)"
    );

    const currentCommand = yield* prepare(
      "SELECT * FROM machine_commands WHERE machine=? AND outcome IS NULL"
    );

    const startCommand = yield* prepare(
      "INSERT INTO machine_commands(id,machine,command,expects_env,outcome,expires_at) VALUES(?,?,?,?,?,?)"
    );

    const finishCommand = yield* prepare(
      "UPDATE machine_commands SET outcome=?,expires_at=?,expects_env=0 WHERE id=?"
    );

    const commandReceipt = yield* prepare(
      "INSERT INTO receipts(request_id,original,command) VALUES(?,?,?)"
    );

    const forgetCommands = yield* prepare(
      "DELETE FROM machine_commands WHERE id IN (SELECT id FROM machine_commands WHERE expires_at<=? ORDER BY expires_at LIMIT ?)"
    );

    const removeReceipt = yield* prepare(
      "DELETE FROM receipts WHERE request_id=?"
    );

    const addReceipt = yield* prepare(
      "INSERT INTO receipts(request_id,original,build) VALUES(?,?,?)"
    );

    const stepOf = yield* prepare(
      "UPDATE snapshot_operations SET step=? WHERE id=? AND status='building' AND step<>?"
    );

    const finishJob = yield* prepare(
      "UPDATE snapshot_operations SET status=?,error=?,step=?,effective=NULL,expires_at=? WHERE id=? AND status='building'"
    );

    const forget = yield* prepare(
      `DELETE FROM receipts WHERE request_id IN (
         SELECT request_id FROM snapshot_operations o CROSS JOIN receipts r ON r.build=o.id
         WHERE o.expires_at<=? ORDER BY o.expires_at LIMIT ?
       )`
    );

    const publish = yield* prepare(
      `INSERT INTO snapshot_names(name, current) VALUES(?, ?)
       ON CONFLICT(name) DO UPDATE SET current = excluded.current`
    );

    const dropName = yield* prepare("DELETE FROM snapshot_names WHERE name=?");

    const pin = yield* prepare("INSERT INTO pins(machine,copy) VALUES(?,?)");

    const unpin = yield* prepare(
      `DELETE FROM pins WHERE machine=?
       RETURNING copy, (SELECT build FROM copies WHERE name=pins.copy) AS build`
    );

    const retire = yield* prepare(
      "INSERT OR IGNORE INTO retirements(build) SELECT build FROM copies WHERE name=?"
    );

    const disposable = yield* prepare(
      `SELECT 1 FROM retirements WHERE build = $build
       AND NOT EXISTS (SELECT 1 FROM pins WHERE copy = $copy)`
    );

    const selectPending = yield* prepare(
      `SELECT id FROM snapshot_operations WHERE status = 'building' AND id > ?
       UNION SELECT owner AS id FROM machines WHERE owner > ?
       UNION SELECT build AS id FROM retirements WHERE build > ?
       ORDER BY id LIMIT 32`
    );

    const { key: fingerprintKey, digest } = yield* readKey;
    const checkKey = yield* prepare("SELECT digest FROM build_key");

    if (checkKey.get()?.["digest"] !== digest) {
      return yield* keyFailure();
    }

    if (format !== applicationId) {
      yield* transaction(db, "upgrade database", () => {
        if (format === beforePublications) {
          db.exec(publicationSchema);
        }

        db.exec(idleWakeSchema);
      });
    }

    const idleStop = yield* prepare(
      "SELECT 1 FROM machines WHERE name=? AND idle_stopped=1"
    );

    const canWake = (row: MachineRow) =>
      row.desired === "stopped" &&
      row.state === "made.settled" &&
      idleStop.get(row.name) !== undefined;

    const markIdle = yield* prepare(
      "UPDATE machines SET idle_stopped=$idle WHERE name=$name AND idle_stopped<>$idle"
    );

    const publications = `SELECT machine AS id,instance,endpoint_id AS endpointId,guest_port AS guestPort,mode,port
      FROM publications`;

    const allPublications = yield* prepare(publications);

    const machinePublications = yield* prepare(
      `${publications} WHERE machine=?`
    );

    const findPublication = yield* prepare(
      `${publications} WHERE machine=? AND instance=? AND guest_port=? AND mode=?`
    );

    const insertPublication = yield* prepare(
      "INSERT INTO publications(endpoint_id,machine,instance,guest_port,port) VALUES(?,?,?,?,?)"
    );

    const readCursor = yield* prepare("SELECT port FROM tcp_cursor");

    const advanceCursor = yield* prepare(
      "UPDATE tcp_cursor SET port=MAX(port,?)"
    );

    const deletePublication = yield* prepare(
      "DELETE FROM publications WHERE endpoint_id=? RETURNING endpoint_id AS id"
    );

    const deletePublications = yield* prepare(
      "DELETE FROM publications WHERE machine=? RETURNING endpoint_id AS id"
    );

    const withdrawals = new Set<(endpointId: string) => void>();

    const withdraw = (deleted: readonly unknown[], commit: AfterCommit) => {
      for (const raw of deleted) {
        const { id } = idOf(raw);
        commit.push(() => {
          for (const notify of withdrawals) {
            notify(id);
          }
        });
      }
    };

    const begun = (operation: Begin) => {
      insertOperation.run({
        ...operation,
        to: operation.kind === "resize" ? encodeSizes(operation.to) : null,
      });
    };

    const environments = new Map<string, OperationEnv>();
    const placements = new Map<string, Placement>();

    const complete = (
      name: string,
      next: MachineRow | "removed",
      afterCommit: AfterCommit
    ) => {
      if (placements.has(name) && !stillNeeded(next)) {
        afterCommit.push(() => placements.delete(name));
      }

      const raw = currentCommand.get(name);

      if (raw === undefined) {
        return;
      }

      const { id, command } = decodeCommand(raw);
      const row = next === "removed" ? rowOf(selectMachine.get(name)) : next;
      const result = outcomeOf(id, command, row, next === "removed");

      if (result.status !== "pending") {
        afterCommit.push(() => environments.delete(id));
        finishCommand.run(
          encodeOutcome(result),
          clock.currentTimeMillisUnsafe() + receiptLifetime,
          id
        );
      }
    };

    const writeMachine = (
      next: MachineRow,
      definition: string | undefined,
      prior?: MachineRow
    ) => {
      const write = prior === undefined ? insertMachine : updateMachine;

      const row = {
        ...next,
        revision: prior === undefined ? next.revision : prior.revision + 1,
        ...(definition === undefined
          ? {}
          : { startup: startupFor(decodeHooks(definition), prior) }),
      };

      write.run(machineColumns(row));

      if (row.desired === "running" && row.state === "made.settled") {
        schedule(row.name, false);
      } else if (
        row.state !== "made.checkingStart" &&
        row.state !== "made.checkingRetry"
      ) {
        unschedule.run(row.name);
      }

      if (definition !== undefined) {
        activateHooks.run(row.name, definition);
      }

      return row;
    };

    const snapshotChanged = yield* Latch.make();
    const wakeSnapshots = () => snapshotChanged.openUnsafe();

    const releasePin = (name: string, commit: AfterCommit) => {
      const released = unpin.get(name);

      if (released !== undefined && disposable.get(released) !== undefined) {
        commit.push(wakeSnapshots);
      }
    };

    const removeMachine = (name: string, commit: AfterCommit) => {
      complete(name, "removed", commit);
      releasePin(name, commit);
      deleteMachine.run(name);
    };

    const tables: Tables = {
      machine: {
        select: selectMachine,
        blocker: (row) => selectPublisher.get(row.name),
        update: (next, afterCommit, begin, prior = next) => {
          const row = writeMachine(
            next,
            !prior.booting && next.booting
              ? hookDefinition(next.hooks)
              : undefined,
            prior
          );

          complete(row.name, row, afterCommit);

          if (row.hooks !== undefined) {
            if (begin?.kind === "stop" || begin?.kind === "resize") {
              claimStop.run(begin.id, row.name);
            } else if (
              begin?.kind === "remove" &&
              row.state === "deleting.sent"
            ) {
              claimRemove.run(begin.id, row.name);
            } else if (row.state === "made.settled") {
              clearStop.run(row.name);
            }
          }

          if (
            row.source.type === "snapshot" &&
            (row.state === "undone" ||
              machineChart.stageOf(row.state) === "made")
          ) {
            releasePin(row.name, afterCommit);
          }

          return row;
        },
        remove: removeMachine,
        decoded: rowOf,

        operation: machineOperationOf,
      },
      copy: {
        select: selectCopy,
        blocker: (row, begin) =>
          begin.kind === "publish"
            ? selectOperation.get("machine", row.machine)
            : undefined,
        update: (row) => {
          updateCopy.run(copyColumns(row));

          return row;
        },
        remove: (name) => {
          deleteCopy.run(name);
        },
        decoded: copyOf,

        operation: copyOperationOf,
      },
    };

    const written = yield* PubSub.unbounded<{
      readonly resource: Watched;
      readonly name: string;
    }>();

    const told = (resource: Watched, name: string) =>
      Effect.asVoid(PubSub.publish(written, { resource, name }));

    const inserting = <A>(
      resource: Subject,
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

    const advanced = <R extends Rows[Subject], O extends Operation>(
      resource: Subject,
      table: Table<R, O>,
      name: string,
      decide: (
        row: R,
        op: O | undefined,
        canPlace: (owner: string | undefined) => boolean
      ) => Decision<R, O>
    ) =>
      transaction(db, `advance ${resource} ${name}`, (commit): Wrote<R> => {
        const raw = table.select.get(name);

        if (raw === undefined) {
          return { answer: { at: "absent" }, wrote: false };
        }

        const row = table.decoded(raw);
        const stored = selectOperation.get(resource, name);
        const op = stored === undefined ? undefined : table.operation(stored);

        const { next, begin, finish } = decide(row, op, (writer) =>
          writer === undefined
            ? currentCommand.get(name)?.["command"] === "create"
            : building.get(writer) !== undefined
        );

        if (begin !== undefined) {
          if (
            begin.kind === "stop" &&
            inUse(row) &&
            currentCommand.get(name) === undefined
          ) {
            return {
              answer: { at: "written", next: row, moved: false },
              wrote: false,
            };
          }

          const other = table.blocker(row, begin);
          const shared = other === undefined ? undefined : operationOf(other);

          const by =
            op !== undefined &&
            (shared === undefined || op.sequence < shared.sequence)
              ? op
              : shared;

          if (by !== undefined) {
            return { answer: { at: "busy", by }, wrote: false };
          }

          begun(begin);
        }

        if (finish && op !== undefined) {
          deleteOperation.run(op.id);
        }

        let saved = next;

        if (next === "removed") {
          table.remove(name, commit);
        } else if (next !== row) {
          saved = table.update(next, commit, begin, row);
        }

        const moved = next !== row;

        if (moved && ("build" in row || row.owner !== undefined)) {
          commit.push(wakeSnapshots);
        }

        return {
          answer: { at: "written", next: saved, moved },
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

    const work = (raw: unknown) => {
      const { error, ...job } = decodeSnapshotOperation(raw);
      const { id } = job;
      const made = selectBuilder.get(id);
      const saved = selectOutput.get(id);
      const builder = made === undefined ? undefined : rowOf(made);
      const output = saved === undefined ? undefined : copyOf(saved);

      const operation: SnapshotOperation = {
        ...job,
        step:
          job.status === "building"
            ? buildStep(job.step, builder, output)
            : job.step,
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
      };
    };

    const snapshotOperation = (raw: unknown) => {
      const { operation, builder, output } = work(raw);

      if (
        operation.status !== "building" ||
        (output !== undefined &&
          copyChart.stageOf(output.state) !== "publishing")
      ) {
        return { operation };
      }

      const active = output ?? builder;

      return active === undefined
        ? { operation }
        : {
            host: active.host,
            operation: {
              ...operation,
              ...transferring(
                output === undefined ? "machine" : "copy",
                active.name
              ),
            },
          };
    };

    const machineNamed = (name: string) => {
      const raw = selectMachine.get(name);

      return raw === undefined ? undefined : rowOf(raw);
    };

    const findMachine = Effect.fn("Store.findMachine")((name: string) =>
      sql(`read ${name}`, () => Option.fromNullishOr(machineNamed(name)))
    );

    const commandById = (id: string) => {
      const raw = selectCommand.get(id, clock.currentTimeMillisUnsafe());

      if (raw === undefined) {
        return;
      }

      const { outcome, command, machine } = decodeCommand(raw);

      if (outcome !== null) {
        return { operation: outcome };
      }

      const row = rowOf(selectMachine.get(machine));

      return {
        host: row.host,
        operation: {
          ...outcomeOf(id, command, row, false),
          ...transferring("machine", machine),
        },
      };
    };

    const receipt = (requestId: string) => {
      const found = selectReceipt.get(
        requestId,
        clock.currentTimeMillisUnsafe()
      );

      if (found === undefined) {
        return;
      }

      const { original, command, build, savedHooks, refused } =
        decodeReceipt(found);

      if (refused !== null) {
        return { original, operation: { refused } };
      }

      if (savedHooks !== null) {
        return { original, operation: { savedHooks } };
      }

      if (command !== null) {
        const operation = commandById(command)?.operation;

        return operation === undefined ? undefined : { original, operation };
      }

      const raw = selectJob.get(build);

      const expiry = Schema.decodeUnknownSync(Schema.NullOr(Schema.Int))(
        raw?.["expires_at"]
      );

      return expiry !== null && expiry <= clock.currentTimeMillisUnsafe()
        ? undefined
        : { original, operation: snapshotOperation(raw).operation };
    };

    const sourceChanged = (source: Source) => {
      if (source.type === "snapshot") {
        const { name, copy } = source;

        if (
          named(name)?.current !== copy ||
          copyOf(selectCopy.get(copy)).state !== "ready"
        ) {
          return new Conflict({
            id: name,
            message: `snapshot ${name} changed during placement; try again`,
          });
        }
      }

      return undefined;
    };

    const recordReceipt = (
      { requestId, original }: BuildIdentity,
      id: string
    ) => {
      removeReceipt.run(requestId);
      addReceipt.run(requestId, original, id);

      return snapshotOperation(selectJob.get(id)).operation;
    };

    const join = (identity: BuildIdentity, source: Source) => {
      const { requestId, target, effective } = identity;

      const before =
        previous(receipt(requestId), identity, isBuild) ??
        sourceChanged(source);

      if (before !== undefined) {
        return before;
      }

      const writer = named(target)?.writer;

      if (writer === null || writer === undefined) {
        return;
      }

      return selectJob.get(writer)?.["effective"] === effective
        ? recordReceipt(identity, writer)
        : new Conflict({
            id: target,
            message: `snapshot ${target} is building; follow operation ${writer} before rebuilding`,
          });
    };

    const insert = (
      row: MachineRow,
      read: Read | undefined,
      definition = hookDefinition(row.hooks)
    ) => {
      const { source } = row;

      const { next, begin: first } =
        read === undefined
          ? { next: row, begin: undefined }
          : applied(machineChart, row, { ...read, type: "read" }, undefined);

      if (next === "removed") {
        throw new Error("create removed its machine");
      }

      const created = writeMachine(next, definition);

      if (source.type === "snapshot") {
        pin.run(row.name, source.copy);
      }

      if (first !== undefined) {
        begun(first);
      }

      return created;
    };

    const admit = (name: string, intent: Intent) =>
      admission(
        name,
        machineNamed(name),
        Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.String))(
          currentCommand.get(name)?.["id"]
        ),
        intent
      );

    const accept = (
      id: string,
      name: string,
      command: MachineOperation["command"],
      next: MachineRow | "removed",
      commit: AfterCommit,
      env?: OperationEnv
    ) => {
      const expectsEnv = env !== undefined && Object.keys(env).length > 0;

      if (expectsEnv) {
        commit.push(() => environments.set(id, env));
      }

      if (command === "stop" || command === "resize") {
        clearStop.run(name);
      }

      if (command === "delete") {
        withdraw(deletePublications.all(name), commit);
      }

      startCommand.run(id, name, command, expectsEnv ? 1 : 0, null, null);

      if (next === "removed") {
        removeMachine(name, commit);
      } else if (command !== "create") {
        tables.machine.update(next, commit);
      }
    };

    const stopIdle = (newId: () => string) =>
      transaction(db, "stop idle machines", (commit) => {
        const accepted: Array<{ name: string; id: string }> = [];

        for (const raw of due.all(clock.currentTimeMillisUnsafe(), idleBatch)) {
          const name = Schema.decodeUnknownSync(Schema.String)(raw["name"]);
          const row = admit(name, "stop");

          if (row instanceof Busy || row instanceof NotFound) {
            continue;
          }

          const decision = commandOn(
            { command: "stop", name },
            row,
            () => false,
            () => inUse(row)
          );

          if ("next" in decision) {
            const id = newId();
            markIdle.run({ name, idle: 1 });
            accept(id, name, "stop", decision.next, commit);
            accepted.push({ name, id });
          } else {
            schedule(name);
          }
        }

        return accepted;
      }).pipe(
        Effect.tap((accepted) =>
          Effect.forEach(accepted, ({ name }) => told("machine", name), {
            discard: true,
          })
        ),
        Effect.uninterruptible
      );

    const submit = (
      identity: CommandIdentity,
      submission: Submission,
      checked?: Checked
    ) =>
      transaction(db, "record command", (commit) => {
        const { requestId, original, id } = identity;
        const { command, env } = submission;

        const prior = previous(
          receipt(requestId),
          identity,
          (op): op is MachineOperation | { readonly refused: MachineRefusal } =>
            "command" in op || "refused" in op
        );

        if (prior !== undefined) {
          return "refused" in prior ? prior.refused : prior;
        }

        const name =
          submission.command === "create"
            ? submission.row.name
            : submission.name;

        let next: MachineRow | "removed";

        if (submission.command === "create") {
          const changedSource =
            sourceChanged(submission.row.source) ??
            placementConflict(submission.row, submission.candidates);

          if (changedSource !== undefined) {
            return changedSource;
          }

          const { hooks } = submission.row;
          const definition = hookDefinition(hooks);

          if (hooks !== undefined && definition === undefined) {
            return notFound("hooks", hooks);
          }

          next = insert(submission.row, submission.read, definition);
          commit.push(() =>
            placements.set(name, { candidates: submission.candidates })
          );
        } else {
          const refuse = (error: MachineRefusal) => {
            const refusal = located(error, {
              id: name,
              action: `${command}Machine`,
              requestId,
            });

            removeReceipt.run(requestId);
            refusalReceipt.run(
              requestId,
              original,
              encodeRefusal(refusal),
              clock.currentTimeMillisUnsafe() + receiptLifetime
            );

            return refusal;
          };

          const { holdId } = submission;

          const guarded =
            submission.command === "start" && submission.idleOnly === true;

          if (holdId === undefined ? guarded : !live(name, holdId)) {
            return refuse(holdLost(name));
          }

          const row = admit(name, command);

          if (row instanceof NotFound || row instanceof Busy) {
            return refuse(row);
          }

          if (guarded && !canWake(row)) {
            return refuse(
              new NotIdle({
                message: `machine ${name} is not stopped by the idle timer`,
              })
            );
          }

          const decision = commandOn(
            submission,
            row,
            (hook) =>
              decodeHooks(selectedDefinition.get(name)?.["definition"])[
                hook
              ] !== undefined,
            () => inUse(row),
            checked
          );

          if ("probe" in decision) {
            return decision;
          }

          if ("row" in decision && decision.row !== row) {
            writeMachine(decision.row, undefined, row);
          }

          if ("refused" in decision) {
            return refuse(decision.refused);
          }

          if (command === "start" || command === "stop") {
            markIdle.run({ name, idle: 0 });
          }

          if ("satisfied" in decision) {
            const result: MachineOperation = {
              id,
              command,
              status: "succeeded",
              machine: decision.satisfied,
            };

            removeReceipt.run(requestId);
            startCommand.run(
              id,
              name,
              command,
              0,
              encodeOutcome(result),
              clock.currentTimeMillisUnsafe() + receiptLifetime
            );
            commandReceipt.run(requestId, original, id);

            return result;
          }

          ({ next } = decision);

          if (decision.revoke) {
            revokeHolds.run(name);
            revokeCommands.run(name);
          }
        }

        removeReceipt.run(requestId);
        accept(id, name, command, next, commit, env);
        commandReceipt.run(requestId, original, id);

        return commandById(id)?.operation;
      });

    const store: Interface = {
      stopIdle,
      watch: Effect.map(
        PubSub.subscribe(written),
        (writes) => (resource, name) =>
          PubSub.take(writes).pipe(
            Effect.repeat({
              until: (write) =>
                write.resource === resource && write.name === name,
            }),
            Effect.asVoid
          )
      ),
      referencedHosts: sql(
        "read host references",
        () =>
          new Set(
            owners
              .all()
              .map((raw) =>
                Schema.decodeUnknownSync(Schema.String)(raw["host"])
              )
          )
      ),
      machines: sql("list machines", () =>
        selectMachines.all().map((raw) => rowOf(raw))
      ).pipe(Effect.withSpan("Store.machines")),
      machinesNamed: (names) =>
        sql("refresh listed machines", () =>
          selectMachinesNamed
            .all(JSON.stringify(names))
            .map((raw) => rowOf(raw))
        ),
      peers: (host, except) =>
        sql("list peers", () =>
          selectPeers.all(host, except).map((raw) => peerOf(raw))
        ),
      findMachine,
      insertMachine: Effect.fn("Store.insertMachine")((row) =>
        inserting(
          "machine",
          row.name,
          () => sourceChanged(row.source) ?? insert(row, undefined)
        )
      ),
      publication: ({ id, instance, guestPort, mode }) =>
        sql("find publication", () => {
          const raw = findPublication.get(id, instance, guestPort, mode);

          return Option.map(Option.fromNullishOr(raw), publicationOf);
        }),
      publications: (id) =>
        sql("list publications", () =>
          (id === undefined
            ? allPublications.all()
            : machinePublications.all(id)
          ).map((raw) => publicationOf(raw))
        ),
      lastPublishedPort: sql("read last published TCP port", () =>
        Schema.decodeUnknownSync(Schema.Natural)(readCursor.get()?.["port"])
      ),
      insertPublication: (row, activate) =>
        transaction(db, "publish endpoint", (commit) => {
          const { id, instance, endpointId, guestPort } = row;
          const machine = machineNamed(id);

          if (
            machine?.instance !== instance ||
            machine.owner !== undefined ||
            machineChart.stageOf(machine.state) !== "made"
          ) {
            return Result.fail(notFound("machine", id));
          }

          const port = row.mode === "tcp" ? row.port : null;
          insertPublication.run(endpointId, id, instance, guestPort, port);

          if (port !== null) {
            advanceCursor.run(port);
          }

          commit.push(activate);

          return Result.void;
        }).pipe(Effect.flatMap(Effect.fromResult)),
      removePublication: (endpointId) =>
        transaction(db, "unpublish endpoint", (commit) => {
          withdraw(deletePublication.all(endpointId), commit);

          return null;
        }),
      onWithdrawal: (notify) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            withdrawals.add(notify);
          }),
          () => Effect.sync(() => withdrawals.delete(notify))
        ),
      findCommand: (id) =>
        sql("read command", () => Option.fromNullishOr(commandById(id))),
      holdMachine: Effect.fn("Store.holdMachine")(function* ({ id, viewer }) {
        const result = yield* transaction(db, "reserve machine", () => {
          const row = admit(id, viewer === true ? "viewer" : "hold");

          if (row instanceof NotFound || row instanceof Busy) {
            return Result.fail(row);
          }

          const holdId = randomUUID();
          insertHold.run(
            holdId,
            id,
            clock.currentTimeMillisUnsafe() + holdLifetime
          );

          schedule(id);

          return Result.succeed({
            holdId,
            lifetimeSeconds,
            ...(canWake(row) ? { idleStopped: true as const } : {}),
          });
        });

        return yield* Effect.fromResult(result);
      }),
      renewHold: Effect.fn("Store.renewHold")(function* ({ id, holdId }) {
        const updated = yield* transaction(db, "renew hold", () => {
          const now = clock.currentTimeMillisUnsafe();

          const result = extendHold.run(now + holdLifetime, holdId, id, now);

          if (result.changes !== 0) {
            schedule(id);
          }

          return result;
        });

        if (updated.changes === 0) {
          return yield* holdLost(id);
        }

        return { lifetimeSeconds };
      }),
      releaseHold: ({ id, holdId }) =>
        transaction(db, "release hold", () => {
          if (live(id, holdId)) {
            releaseHold.run(holdId, id);
            schedule(id);
          }

          return null;
        }),
      reservation: Effect.fn("Store.reservation")(function* ({ id, holdId }) {
        const result = yield* sql("check reservation", () => {
          const row = admit(id, "hold");

          if (row instanceof NotFound || row instanceof Busy) {
            return row;
          }

          return live(id, holdId) ? row : holdLost(id);
        });

        if ("_tag" in result) {
          return yield* result;
        }

        return result;
      }),
      promoteHold: Effect.fn("Store.promoteHold")(function* (command) {
        const { id, holdId, instance } = command;

        const refused = yield* transaction(db, "promote hold", () => {
          const row = admit(id, "hold");

          if (row instanceof NotFound || row instanceof Busy) {
            return row;
          }

          if (row.instance !== instance) {
            return holdLost(id);
          }

          if (
            insertCommandHold.run({
              ...commandHoldColumns(command),
              now: clock.currentTimeMillisUnsafe(),
            }).changes === 0
          ) {
            return live(id, holdId)
              ? new Busy({
                  id,
                  message:
                    "this terminal already has a command hold; the reservation was not consumed",
                })
              : holdLost(id);
          }

          releaseHold.run(holdId, id);
          schedule(id);

          return undefined;
        });

        if (refused !== undefined) {
          return yield* refused;
        }
      }),
      commandHolds: (after, limit) =>
        sql("list command holds", () =>
          selectCommandHolds.all(after, limit).map((raw) => commandHoldOf(raw))
        ),
      commandMachine: ({ id, holdId, instance }) =>
        sql("find command machine", () =>
          Option.map(
            Option.fromNullishOr(
              selectCommandMachine.get(holdId, id, instance)
            ),
            rowOf
          )
        ),
      endCommand: ({ id, holdId, instance }) =>
        transaction(db, "end command hold", () => {
          if (endCommand.run(holdId, id, instance).changes !== 0) {
            schedule(id);
          }
        }),
      submit: Effect.fn("Store.submit")(
        function* (identity, submission, probe) {
          const first = yield* submit(identity, submission);

          const result =
            first !== undefined && "probe" in first
              ? yield* submit(identity, submission, {
                  ...first,
                  ...(yield* probe(first.probe)),
                })
              : first;

          if (result === undefined || "probe" in result) {
            return yield* new Internal({
              message: "Missing decision after submission",
            });
          }

          if ("_tag" in result) {
            return yield* refusalFor(submission.command, result);
          }

          if (result.id === identity.id) {
            yield* told("machine", result.machine.id);
          }

          return result;
        }
      ),
      saveHooks: Effect.fn("Store.saveHooks")(function* ({
        requestId,
        name,
        ...commands
      }) {
        const definition = encodeHooks(commands);
        const original = store.fingerprint(`saveHooks:${name}:${definition}`);

        const answer = yield* transaction(db, "save hooks", () => {
          const prior = previous(
            receipt(requestId),
            { requestId, original },
            (op): op is SavedHooks => "savedHooks" in op
          );

          if (prior !== undefined) {
            return prior;
          }

          writeHooks.run(name, definition);
          removeReceipt.run(requestId);
          hookReceipt.run(
            requestId,
            original,
            name,
            clock.currentTimeMillisUnsafe() + receiptLifetime
          );

          return { savedHooks: name };
        });

        return answer instanceof Conflict ? yield* answer : answer;
      }),
      getHooks: Effect.fn("Store.getHooks")(function* (name) {
        const hooks = yield* sql("read hooks", () => {
          const definition = hookDefinition(name);

          return definition === undefined ? undefined : decodeHooks(definition);
        });

        return hooks === undefined
          ? yield* notFound("hooks", name)
          : { name, ...hooks };
      }),
      startupCommand: ({ id, name }, hook) =>
        sql("read startup command", () => {
          const selected = startupOf(selectedHooks.get(id, name));
          const env = environments.get(selected.id);

          if (selected.expectsEnv && env === undefined) {
            return "inputsLost";
          }

          const command = selected.definition[hook];

          if (command === undefined) {
            throw new Error(`no ${hook} selected for ${name}`);
          }

          return env === undefined ? command : { ...command, env };
        }),
      leaveHook: ({ id, name, kind }) =>
        sql("read selected hook", () => {
          const selected = selectedHooks.get(id, name);
          const remove = kind === "remove";

          if (selected?.[remove ? "remove_owner" : "stop_owner"] !== id) {
            return;
          }

          const hook = decodeHooks(selected["definition"])[
            remove ? "beforeDelete" : "beforeStop"
          ];

          if (hook === undefined) {
            return;
          }

          const env =
            selected["command"] === (remove ? "delete" : kind)
              ? environments.get(idOf(selected).id)
              : undefined;

          return env === undefined ? hook : { ...hook, env };
        }),
      placement: (name) => placements.get(name),
      fingerprint: (input) =>
        createHmac("sha256", fingerprintKey).update(input).digest("hex"),
      matchesBuild: (id, effective) =>
        sql(
          "check the builder inputs",
          () => selectJob.get(id)?.["effective"] === effective
        ),
      findReceipt: (requestId) =>
        sql("read receipt", () => Option.fromNullishOr(receipt(requestId))),
      noteTransfer: (id, sample) =>
        sql("record transfer progress", () => {
          const encoded = sample === undefined ? null : JSON.stringify(sample);
          writeTransfer.run({ sample: encoded, id });
        }),
      noteBuildStep: (id, step) =>
        sql("record build progress", () => {
          stepOf.run(step, id, step);
        }),
      joinBuild: Effect.fn("Store.joinBuild")(function* (identity, source) {
        const answer = yield* transaction(db, "join build", () =>
          join(identity, source)
        );

        return answer instanceof Conflict ? yield* answer : answer;
      }),
      acceptBuild: Effect.fn("Store.acceptBuild")(
        (identity, row, read, placement) =>
          transaction(db, "accept build", (afterCommit) => {
            const joined =
              join(identity, row.source) ??
              placementConflict(row, placement.candidates);

            if (joined !== undefined) {
              return joined;
            }

            insertJob.run(
              row.owner,
              identity.target,
              DateTime.formatIso(row.createdAt),
              identity.effective
            );
            insert(row, read);

            afterCommit.push(() => placements.set(row.name, placement));

            return recordReceipt(identity, row.owner);
          }).pipe(
            Effect.flatMap((answer) => {
              if (answer instanceof Conflict) {
                return Effect.fail(answer);
              }

              return answer.id === row.owner
                ? Effect.as(told("machine", row.name), answer)
                : Effect.succeed(answer);
            })
          )
      ),
      advance: (resource, name, decide) =>
        advanced(resource, tables[resource], name, decide).pipe(
          Effect.withSpan("Store.advance")
        ),
      expire: Effect.fn("Store.expire")(function* (before) {
        const now = yield* Clock.currentTimeMillis;
        yield* sql("expire failed machines", () =>
          deleteExpired.run(DateTime.formatIso(before))
        );

        const full = sql("expire receipts and holds", () => {
          const holds = forgetHolds.run(now, expiryBatch);
          const builds = forget.run(now, expiryBatch);
          const commands = forgetCommands.run(now, expiryBatch);
          const receipts = forgetReceipts.run(now, expiryBatch);

          return (
            holds.changes === expiryBatch ||
            builds.changes === expiryBatch ||
            commands.changes === expiryBatch ||
            receipts.changes === expiryBatch
          );
        });

        while (yield* full) {
          yield* Effect.yieldNow;
        }
      }),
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
          if (building.get(record.build) === undefined) {
            return new Conflict({
              id: record.build,
              message: "publication revoked",
            });
          }

          insertCopy.run(copyColumns(record));

          return undefined;
        })
      ),
      snapshotChanged,
      snapshots: sql("list snapshots", () => listSnapshots.all().map(snapshot)),
      findSnapshot: (name) =>
        sql("read snapshot", () =>
          Option.map(Option.fromNullishOr(findSnapshot.get(name)), snapshot)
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
          Option.map(Option.fromNullishOr(selectJob.get(id)), snapshotOperation)
        ),
      pending: (after) =>
        sql("read pending snapshots", () =>
          selectPending.all(after, after, after).map((raw) => {
            const { id } = idOf(raw);
            const job = work(selectJob.get(id));

            return {
              ...job,
              retire:
                job.output !== undefined &&
                disposable.get({ build: id, copy: job.output.name }) !==
                  undefined,
            };
          })
        ),
      advanceSnapshot: (name, decide) =>
        transaction(db, "advance snapshot", (afterCommit) => {
          const found = named(name);

          if (found === undefined) {
            return Result.fail(
              new NotFound({ id: name, message: `no snapshot ${name}` })
            );
          }

          const { current, writer } = found;
          const raw = writer === null ? undefined : selectOutput.get(writer);
          const output = raw === undefined ? undefined : copyOf(raw);
          const next = decide({ current, writer, output });

          if (next === undefined) {
            return Result.succeed(Effect.void);
          }

          if (next.current !== current) {
            if (next.current === null) {
              dropName.run(name);
            } else {
              publish.run(name, next.current);
            }

            if (current !== null) {
              retire.run(current);
            }
          }

          if (writer !== null) {
            const expiry = clock.currentTimeMillisUnsafe() + receiptLifetime;

            if (next.error === undefined) {
              finishJob.run("published", null, "publish", expiry, writer);
            } else {
              const {
                operation: { step },
                builder,
              } = work(selectJob.get(writer));

              if (builder !== undefined) {
                afterCommit.push(() => placements.delete(builder.name));
              }

              finishJob.run(
                "failed",
                encodeError(next.error),
                step,
                expiry,
                writer
              );

              if (output !== undefined) {
                retire.run(output.name);
              }
            }
          }

          afterCommit.push(wakeSnapshots);

          return Result.succeed(
            writer === null ? Effect.void : told("snapshotOperation", writer)
          );
        }).pipe(
          Effect.flatMap(Effect.fromResult),
          Effect.flatten,
          Effect.uninterruptible
        ),
      operationOn: (resource, name) =>
        sql(`read the operation on ${name}`, () => {
          const row = selectOperation.get(resource, name);

          return row === undefined
            ? Option.none()
            : Option.some(tables[resource].operation(row));
        }).pipe(Effect.withSpan("Store.operationOn")),
    };

    return store;
  });

export const layer = (
  owner: Owner
): Layer.Layer<Store, CannotStart | Internal, FileSystem.FileSystem> =>
  Layer.effect(Store, open(owner));
