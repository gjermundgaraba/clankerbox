import { Conflict, Internal, Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect, FileSystem, Schema } from "effect";

import { Handle, missingCopy, timeoutFail } from "../../runtime.ts";
import type { Identity, Origin, Target, Sized } from "../../runtime.ts";
import { files } from "../process.ts";
import type { Api } from "./api.ts";
import { bounded, untilRest } from "./http.ts";
import { traits } from "./traits.ts";

const Reservation = Schema.Struct({
  source: Schema.String,
  snapshotId: Schema.optionalKey(Schema.NonEmptyString),
  deleting: Schema.Boolean,
});

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Reservation));

const pending = () =>
  new Conflict({ message: "Boat has not confirmed the end of this save" });

const failed = () =>
  new Internal({
    message: "Boat could not confirm the saved snapshot's identity and access",
  });

export const destination = ({ instance }: Identity) =>
  Handle.make(`cbx-${instance}`);

// Boat reports no progress during a save, even in updatedAt or lastSnapshotAttemptAt:
// https://github.com/gjermundgaraba/clankerbox/commit/cfb98b89977939811607608dcfd4f10671b041b9
const savingWithin = Duration.hours(2);

export const snapshots = Effect.fn("Boat.snapshots")(function* (
  api: Api,
  dir: string
) {
  const fs = yield* FileSystem.FileSystem;
  yield* files(
    "create the Boat reservation directory",
    fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
  );
  const path = (name: string) => `${dir}/${name}`;

  const record = (name: string, value: typeof Reservation.Type) => {
    const file = path(name);

    return files(
      "reserve the Boat save",
      Effect.andThen(
        fs.writeFileString(`${file}.next`, JSON.stringify(value), {
          mode: 0o600,
        }),
        fs.rename(`${file}.next`, file)
      )
    ).pipe(Effect.uninterruptible);
  };

  const reservation = (name: string) =>
    files(
      "read the Boat reservation",
      fs
        .readFileString(path(name))
        .pipe(
          Effect.catchReason(
            "PlatformError",
            "NotFound",
            () => Effect.undefined
          )
        )
    ).pipe(
      Effect.flatMap((text) =>
        text === undefined
          ? Effect.undefined
          : decode(text).pipe(Effect.mapError(failed))
      )
    );

  const forget = (name: string) =>
    files(
      "remove the Boat reservation",
      fs.remove(path(name), { force: true })
    );

  const read = (name: string) => api.saved(name).pipe(Effect.mapError(failed));

  const copySource = Effect.fn("Boat.copySource")(function* (copy: Sized) {
    const name = destination(copy);
    const held = yield* reservation(name);
    const found = yield* read(name);

    if (
      held === undefined ||
      held.deleting ||
      held.snapshotId === undefined ||
      found?.status !== "ready" ||
      found.name !== name ||
      found.snapshotId !== held.snapshotId ||
      found.sourceSandboxId !== held.source
    ) {
      return yield* missingCopy(traits.runtime, copy);
    }

    return name;
  });

  const source = Effect.fn("Boat.source")(function* (origin: Origin) {
    if (origin._tag === "image") {
      const [name, id, ...extra] = origin.image.split("@");

      if (
        name === undefined ||
        id === undefined ||
        id === "" ||
        extra.length > 0 ||
        !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(name) ||
        name.startsWith("cbx-")
      ) {
        return yield* new Invalid({
          message:
            "A Boat base must be a unique operator snapshot name@snapshotId outside the cbx- prefix",
        });
      }

      const base = yield* read(name);

      if (
        base?.status !== "ready" ||
        base.name !== name ||
        base.snapshotId !== id
      ) {
        return yield* failed();
      }

      return name;
    }

    return yield* copySource(origin.copy);
  });

  const save = Effect.fn("Boat.save")(function* (
    machine: Target,
    copy: Identity
  ) {
    const name = destination(copy);

    if (
      (yield* reservation(name)) !== undefined ||
      (yield* read(name)) !== undefined
    ) {
      return yield* failed();
    }

    const held = { source: machine.handle, deleting: false };
    yield* record(name, held);
    yield* api.save(machine.handle, name).pipe(
      Effect.catchTag("Unanswered", () => Effect.void),
      Effect.tapError((error) =>
        error._tag === "Unreadable" ||
        (error._tag === "Refused" && error.status < 500)
          ? forget(name)
          : Effect.void
      ),
      Effect.mapError(failed),
      bounded("save snapshot")
    );

    const found = yield* untilRest(
      read(name),
      (snapshot) => snapshot?.status !== "saving",
      Duration.millis(500)
    ).pipe(timeoutFail(savingWithin, failed));

    if (
      found?.status !== "ready" ||
      found.name !== name ||
      found.sourceSandboxId !== held.source ||
      found.snapshotId === undefined
    ) {
      return yield* failed();
    }

    yield* record(name, { ...held, snapshotId: found.snapshotId });

    return name;
  });

  const remove = Effect.fn("Boat.deleteCopy")(function* (copy: Target) {
    const name = destination(copy);
    const held = yield* reservation(name);

    if (held === undefined) {
      return;
    }

    const found = yield* read(name);

    if (found === undefined) {
      if (!held.deleting && held.snapshotId === undefined) {
        return yield* pending();
      }
    } else {
      if (
        found.name !== name ||
        found.sourceSandboxId !== held.source ||
        (held.snapshotId !== undefined && found.snapshotId !== held.snapshotId)
      ) {
        return yield* failed();
      }

      if (found.status !== "ready" && found.status !== "failed") {
        return yield* pending();
      }

      yield* record(name, { ...held, deleting: true });
      yield* api.unsave(name).pipe(Effect.mapError(failed));

      if ((yield* read(name)) !== undefined) {
        return yield* pending();
      }
    }

    yield* forget(name);
  }, bounded("delete saved snapshot"));

  return { source, save, remove, copySource };
});
