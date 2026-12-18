import { DatabaseSync } from "node:sqlite";

import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Schema, SchemaGetter } from "effect";

import { CannotStart } from "../../runtime.ts";

const OptionalId = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(Schema.UndefinedOr(Schema.String), {
    decode: SchemaGetter.transform((value) => value ?? undefined),
    encode: SchemaGetter.transform((value) => value ?? null),
  })
);

const Claim = Schema.Struct({
  instance: Schema.String,
  source: Schema.NullOr(Schema.String),
  vm: OptionalId,
  candidate: OptionalId,
  copy: OptionalId,
  retiring: Schema.BooleanFromBit,
});

export type Claim = typeof Claim.Type;

const claimOf = Schema.decodeUnknownSync(Schema.UndefinedOr(Claim));

const applicationId = 0x63_62_78_42;

const initialize = (db: DatabaseSync, host: string, account: string) => {
  db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");

  const id = db.prepare("PRAGMA application_id").get()?.["application_id"];

  if (
    id === 0 &&
    db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined
  ) {
    db.exec(`PRAGMA application_id = ${applicationId};
      CREATE TABLE owner(host TEXT NOT NULL, account TEXT NOT NULL) STRICT;
      CREATE TABLE claims(
        instance TEXT PRIMARY KEY,
        source TEXT CHECK(source IS NOT NULL OR (vm IS NULL AND retiring=1)),
        vm TEXT UNIQUE,
        candidate TEXT CHECK(candidate IS NULL OR (vm IS NULL AND source IS NOT NULL)),
        copy TEXT UNIQUE CHECK(copy IS NULL OR vm IS NOT NULL),
        retiring INTEGER NOT NULL DEFAULT 0 CHECK(retiring IN (0,1))
      ) STRICT`);
    db.prepare("INSERT INTO owner VALUES(?, ?)").run(host, account);
  } else if (
    id !== applicationId ||
    !db
      .prepare("SELECT 1 FROM owner WHERE host=? AND account=?")
      .get(host, account)
  ) {
    throw new Error(
      "not a compatible Boxd database for this host, organization, member and region"
    );
  }

  db.exec("COMMIT");
};

const describe = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const sql = <A>(what: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new Internal({ message: `Boxd claims: ${what}: ${describe(cause)}` }),
  });

const claims = (db: DatabaseSync) => {
  const insert = db.prepare(
    "INSERT INTO claims(instance, source) VALUES(?, ?)"
  );

  const byInstance = db.prepare("SELECT * FROM claims WHERE instance=?");
  const byCopy = db.prepare("SELECT * FROM claims WHERE copy=?");

  const reported = db.prepare(
    `UPDATE claims SET candidate=? WHERE instance=? AND vm IS NULL AND candidate IS NULL RETURNING *`
  );

  const bind = db.prepare(`UPDATE claims SET vm=?,candidate=NULL
    WHERE instance=? AND (vm IS NULL OR vm=?) AND (candidate IS NULL OR candidate=?) RETURNING *`);

  const transfer = db.prepare(`UPDATE claims SET copy=?
    WHERE instance=? AND vm=? AND copy IS NULL AND retiring=0`);

  const retire = db.prepare(`INSERT INTO claims(instance,retiring) VALUES (?,1)
    ON CONFLICT(instance) DO UPDATE SET retiring=1
    WHERE copy IS NULL AND (? IS NULL OR vm=?) RETURNING *`);

  const retireCopy = db.prepare(
    "UPDATE claims SET retiring=1 WHERE copy=? RETURNING *"
  );

  return {
    reserve: (instance: string, source: string) =>
      sql(`reserve ${instance}`, () => {
        insert.run(instance, source);
      }),
    get: (instance: string) =>
      sql(`read ${instance}`, () => claimOf(byInstance.get(instance))),
    copied: (copy: string) =>
      sql(`read copy ${copy}`, () => claimOf(byCopy.get(copy))),
    reported: (instance: string, id: string) =>
      sql(`record fork response ${id} for ${instance}`, () =>
        claimOf(reported.all(id, instance)[0])
      ),
    bind: (instance: string, vm: string) =>
      sql(`bind ${instance}`, () => {
        const bound = claimOf(bind.all(vm, instance, vm, vm)[0]);

        if (!bound) {
          throw new Error("no reservation or already bound to another VM");
        }

        return bound;
      }),
    publish: (instance: string, vm: string, copy: string) =>
      sql(`publish ${instance} as ${copy}`, () => {
        if (transfer.run(copy, instance, vm).changes === 0) {
          throw new Error("the builder has no live claim on this VM");
        }
      }),
    retire: (instance: string, vm: string | undefined) =>
      sql(`retire ${instance}`, () => {
        const retired = claimOf(
          retire.all(instance, vm ?? null, vm ?? null)[0]
        );

        if (
          vm !== undefined &&
          (retired?.source === null ||
            (retired === undefined &&
              byInstance.get(instance)?.["copy"] === null))
        ) {
          throw new Error("the handle doesn't match the claimed VM");
        }

        return retired;
      }),
    retireCopy: (copy: string) =>
      sql(`retire copy ${copy}`, () => claimOf(retireCopy.all(copy)[0])),
  };
};

export type Claims = ReturnType<typeof claims>;

export const make = Effect.fnUntraced(function* (
  dir: string,
  host: string,
  account: string
) {
  const file = `${dir}/boxd.db`;

  const failed = (cause: unknown) =>
    new CannotStart({
      message: `cannot open Boxd claims at ${file}: ${describe(cause)}`,
    });

  const fs = yield* FileSystem.FileSystem;

  yield* fs
    .makeDirectory(dir, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(failed));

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

  return yield* Effect.try({
    try: () => {
      initialize(db, host, account);

      return claims(db);
    },
    catch: failed,
  });
});
