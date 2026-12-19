import { Conflict, Internal, Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect } from "effect";

import { Handle, missingCopy, timeoutFail } from "../../runtime.ts";
import type { Identity, Origin, Target, Sized } from "../../runtime.ts";
import type { Api, SavedSnapshot } from "./api.ts";
import type { Claims } from "./claims.ts";
import { bounded, untilRest } from "./http.ts";
import { traits } from "./traits.ts";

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

export const snapshots = (
  api: Api,
  { reservation, reserve, record, forget }: Claims
) => {
  const read = (name: string) => api.saved(name).pipe(Effect.mapError(failed));

  const copySource = Effect.fn("Boat.copySource")(function* (copy: Sized) {
    const name = destination(copy);
    const held = yield* reservation(name);
    const found = yield* read(name);

    if (
      held === undefined ||
      held.phase !== "finished" ||
      held.snapshotId === null ||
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

    yield* reserve(name, machine.handle);
    let pinned: string | undefined;

    const pin = Effect.fnUntraced(function* (found: SavedSnapshot | undefined) {
      if (
        found?.name !== name ||
        found.sourceSandboxId !== machine.handle ||
        found.snapshotId === undefined ||
        pinned === found.snapshotId
      ) {
        return;
      }

      yield* record(name, found.snapshotId, "pending");
      pinned = found.snapshotId;
    });

    yield* api.save(machine.handle, name).pipe(
      Effect.tapError(() => forget(name)),
      Effect.mapError(failed),
      Effect.tap(pin),
      bounded("save snapshot")
    );

    const found = yield* untilRest(
      read(name).pipe(
        Effect.tap((current) =>
          current?.status === "saving" ? pin(current) : Effect.void
        )
      ),
      (snapshot) => snapshot?.status !== "saving",
      Duration.millis(500)
    ).pipe(timeoutFail(savingWithin, failed));

    if (
      (found?.status !== "ready" && found?.status !== "failed") ||
      found.name !== name ||
      found.sourceSandboxId !== machine.handle ||
      found.snapshotId === undefined
    ) {
      return yield* failed();
    }

    yield* record(name, found.snapshotId, "finished");

    if (found.status === "failed") {
      return yield* failed();
    }

    return name;
  });

  const remove = Effect.fn("Boat.deleteCopy")(function* (
    copy: Target & { readonly unconfirmed?: true }
  ) {
    const name = destination(copy);
    const held = yield* reservation(name);

    if (held === undefined) {
      if (copy.unconfirmed !== true && (yield* read(name)) !== undefined) {
        return yield* failed();
      }

      return;
    }

    const found = yield* read(name);

    if (found === undefined) {
      if (held.phase === "pending") {
        return yield* pending();
      }
    } else {
      if (
        (copy.unconfirmed !== true && held.snapshotId === null) ||
        found.name !== name ||
        found.sourceSandboxId !== held.source ||
        (held.snapshotId !== null && found.snapshotId !== held.snapshotId)
      ) {
        return yield* failed();
      }

      if (found.status !== "ready" && found.status !== "failed") {
        if (held.snapshotId === null && found.snapshotId !== undefined) {
          yield* record(name, found.snapshotId, "pending");
        }

        return yield* pending();
      }

      yield* record(name, found.snapshotId ?? null, "deleting");
      yield* api.unsave(name).pipe(Effect.mapError(failed));

      if ((yield* read(name)) !== undefined) {
        return yield* pending();
      }
    }

    yield* forget(name);
  }, bounded("delete saved snapshot"));

  return { source, save, remove, copySource };
};
