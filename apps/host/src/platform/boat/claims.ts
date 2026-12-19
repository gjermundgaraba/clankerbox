import { DatabaseSync } from "node:sqlite";

import { isId } from "@clankerbox/host-contract/traits";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Schema } from "effect";

import { CannotStart } from "../../runtime.ts";

const applicationId = 0x63_62_78_62;

const retiredOf = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        instance: Schema.String.check(Schema.makeFilter(isId)),
        buriedAt: Schema.DateTimeUtcFromString,
      })
    )
  )
);

const Phase = Schema.Literals(["pending", "finished", "deleting"]);

const reservationOf = Schema.decodeUnknownSync(
  Schema.UndefinedOr(
    Schema.Struct({
      source: Schema.String,
      snapshotId: Schema.NullOr(Schema.NonEmptyString),
      phase: Phase,
    })
  )
);

const describe = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const sql = <A>(what: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new Internal({ message: `Boat claims: ${what}: ${describe(cause)}` }),
  });

const claims = (db: DatabaseSync) => {
  const any = db.prepare("SELECT 1 FROM retired LIMIT 1");
  const lookup = db.prepare("SELECT 1 FROM retired WHERE instance=?");

  const bury = db.prepare(
    "INSERT INTO retired VALUES (?) ON CONFLICT DO NOTHING"
  );

  const byName = db.prepare("SELECT * FROM saves WHERE name=?");
  const reserve = db.prepare("INSERT INTO saves(name,source) VALUES (?,?)");

  const record =
    db.prepare(`UPDATE saves SET snapshotId=$id, phase=coalesce($phase,phase)
     WHERE name=$name AND (snapshotId IS NULL OR snapshotId=$id) AND ($phase IS NULL OR phase='pending' OR $phase='deleting')`);

  const forget = db.prepare("DELETE FROM saves WHERE name=?");

  return {
    anyRetired: sql("check for retirements", () => any.get() !== undefined),
    retired: (instance: string) =>
      sql(`check ${instance}`, () => lookup.get(instance) !== undefined),
    bury: (instance: string) =>
      sql(`retire ${instance}`, () => {
        bury.run(instance);
      }),
    reservation: (name: string) =>
      sql(`read ${name}`, () => reservationOf(byName.get(name))),
    reserve: (name: string, source: string) =>
      sql(`reserve ${name}`, () => {
        reserve.run(name, source);
      }),
    record: (
      name: string,
      snapshotId: string | null,
      phase: typeof Phase.Type | null
    ) =>
      sql(`record ${name}`, () => {
        if (record.run({ id: snapshotId, phase, name }).changes === 0) {
          throw new Error("no matching reservation");
        }
      }),
    forget: (name: string) =>
      sql(`clear ${name}`, () => {
        forget.run(name);
      }),
  };
};

export type Claims = ReturnType<typeof claims>;

export const make = Effect.fnUntraced(function* (dir: string, host: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${dir}/boat.db`;
  const marker = `${dir}/initialized`;

  const failed = (cause: unknown) =>
    new CannotStart({
      message: `cannot open Boat claims at ${file}: ${describe(cause)}`,
    });

  const saves = yield* fs.readDirectory(`${dir}/saves`).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
    Effect.mapError(failed)
  );

  if (saves.length > 0) {
    return yield* failed(
      "incompatible Boat saves directory; keep the existing state intact"
    );
  }

  const initialized = yield* fs.exists(marker).pipe(Effect.mapError(failed));

  if (initialized && !(yield* fs.exists(file).pipe(Effect.mapError(failed)))) {
    return yield* failed(
      "database missing; restore the complete state directory"
    );
  }

  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new DatabaseSync(file, { timeout: 0 }),
      catch: failed,
    }),
    (opened) =>
      Effect.sync(() => {
        opened.close();
      })
  );

  const fresh = yield* Effect.try({
    try: () => {
      db.exec(
        "PRAGMA synchronous=EXTRA; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE"
      );
      const id = db.prepare("PRAGMA application_id").get()?.["application_id"];

      if (
        !initialized &&
        id === 0 &&
        !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
      ) {
        return true;
      }

      if (
        id !== applicationId ||
        !db.prepare("SELECT 1 FROM owner WHERE host=?").get(host)
      ) {
        throw new Error("not a compatible Boat database for this host");
      }

      return false;
    },
    catch: failed,
  });

  if (fresh) {
    const old = `${dir}/tombstones.json`;

    const keys = yield* fs.readFileString(old).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed("[]")
      ),
      Effect.flatMap(retiredOf),
      Effect.mapError(failed)
    );

    yield* Effect.try({
      try: () => {
        db.exec(`PRAGMA application_id=${applicationId};
        CREATE TABLE owner(host TEXT NOT NULL) STRICT;
        CREATE TABLE retired(instance TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
        CREATE TABLE saves(
          name TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          snapshotId TEXT,
          phase TEXT NOT NULL DEFAULT 'pending' CHECK(phase IN ('pending','finished','deleting'))
        ) STRICT, WITHOUT ROWID`);
        db.prepare("INSERT INTO owner VALUES(?)").run(host);
        const insert = db.prepare("INSERT INTO retired VALUES (?)");

        for (const { instance } of keys) {
          insert.run(instance);
        }
      },
      catch: failed,
    });
  }

  const opened = yield* Effect.try({
    try: () => {
      db.exec("COMMIT");

      return claims(db);
    },
    catch: failed,
  });

  if (!initialized) {
    yield* fs
      .makeDirectory(marker, { mode: 0o700 })
      .pipe(Effect.mapError(failed));
  }

  for (const parent of [dir, `${dir}/..`, `${dir}/../..`]) {
    yield* Effect.scoped(
      Effect.flatMap(fs.open(parent), (fileHandle) => fileHandle.sync)
    ).pipe(Effect.mapError(failed));
  }

  return opened;
});
