import { Clock, Effect, Fiber } from "effect";

import type { Interface } from "./client.ts";
import {
  Busy,
  HoldLost,
  Internal,
  located,
  Missing,
  Unavailable,
  WrongState,
} from "./errors.ts";
import type { ClankerboxError } from "./errors.ts";
import { isResting } from "./resources.ts";
import type { Machine } from "./resources.ts";

type Holds = Pick<Interface, "holdMachine" | "renewHold" | "releaseHold">;

export const elapsedSinceNow = (clock: Clock.Clock) => {
  const wall = clock.currentTimeMillisUnsafe();
  const mono = clock.monotonicTimeNanosUnsafe();

  return () =>
    Math.max(
      clock.currentTimeMillisUnsafe() - wall,
      Number(clock.monotonicTimeNanosUnsafe() - mono) / 1_000_000
    );
};

const release = (client: Holds, id: string, holdId: string) =>
  Effect.ignore(client.releaseHold({ id, holdId }));

export const reserveCommand = Effect.fnUntraced(function* (
  client: Holds & Pick<Interface, "promoteTerminalHold">,
  id: string
) {
  let promoted = false;

  const { holdId } = yield* Effect.acquireRelease(
    client.holdMachine({ id }),
    (hold) => (promoted ? Effect.void : release(client, id, hold.holdId))
  );

  return Effect.fnUntraced(function* ({
    uid,
    session,
  }: {
    readonly uid: number;
    readonly session: string;
  }) {
    yield* client.promoteTerminalHold({ id, holdId, uid, session });
    promoted = true;
  });
});

export const reserve = Effect.fnUntraced(function* (
  client: Holds,
  id: string,
  viewer?: boolean
) {
  const clock = yield* Clock.Clock;
  let elapsed = elapsedSinceNow(clock);

  const { holdId, lifetimeSeconds, ...hint } = yield* Effect.acquireRelease(
    client.holdMachine({ id, viewer: viewer ?? false }),
    (hold) => release(client, id, hold.holdId)
  );

  let lifetime = lifetimeSeconds * 1000;

  const lost = new HoldLost({
    action: "renewHold",
    id,
    message: `machine ${id}'s hold could not be confirmed; check any effects before acquiring again`,
  });

  const remaining = () => lifetime - elapsed();

  const refresh = Effect.gen(function* () {
    let delay = 30_000;

    while (true) {
      yield* Effect.sleep(Math.min(delay - elapsed(), remaining()));
      const left = remaining();

      if (left <= 0) {
        return yield* lost;
      }

      const since = elapsedSinceNow(clock);

      const result = yield* client.renewHold({ id, holdId }).pipe(
        Effect.timeoutOrElse({
          duration: left,
          orElse: () => Effect.fail(lost),
        }),
        Effect.catchTag("Unavailable", () => Effect.undefined),
        Effect.mapError(() => lost)
      );

      if (remaining() <= 0) {
        return yield* lost;
      }

      if (result === undefined) {
        delay = elapsed() + 2000;
      } else {
        elapsed = since;
        lifetime = result.lifetimeSeconds * 1000;
        delay = 30_000;
      }
    }
  });

  const renewal = yield* Effect.forkScoped(refresh);

  const check = Effect.suspend(() =>
    remaining() > 0 && renewal.pollUnsafe() === undefined
      ? Effect.void
      : Effect.fail(lost)
  );

  return { holdId, ...hint, check, lost: Fiber.join(renewal) };
});

const readyOrStart = (
  machine: Machine,
  start?: ReturnType<Interface["startMachine"]>
) => {
  const { id, phase, state, desired, startup } = machine;

  if (state === "unknown") {
    return Effect.fail(
      new Unavailable({
        id,
        action: "getMachine",
        readOnly: true,
        message: `cannot confirm machine ${id}'s state; inspect it before trying again`,
      })
    );
  }

  if (!isResting(phase)) {
    return Effect.fail(
      new Busy({
        id,
        action: "holdMachine",
        message: `machine ${id} is busy (${phase}); inspect it before trying again`,
      })
    );
  }

  if (state === "missing") {
    return Effect.fail(
      new Missing({
        id,
        machine: id,
        action: "holdMachine",
        message: `machine ${id} is missing; check its disk`,
      })
    );
  }

  if (
    state === "running" &&
    phase === "settled" &&
    desired === "running" &&
    startup !== undefined &&
    startup._tag !== "pending"
  ) {
    return Effect.succeed(machine);
  }

  if (start !== undefined) {
    return Effect.map(start, (operation) => operation.machine);
  }

  return Effect.fail(
    machine.error
      ? located(machine.error, { id, action: "getMachine" })
      : new WrongState({
          id,
          machine: id,
          state,
          action: "holdMachine",
          message: `machine ${id} is ${state} (${phase}); only an idle stop permits automatic start`,
        })
  );
};

type Acquisition = Holds &
  Pick<Interface, "getMachine" | "startMachine"> & {
    readonly followBlocker: (
      id: string,
      busy: Busy,
      allowStop: boolean
    ) => Effect.Effect<"start" | "stop", ClankerboxError>;
  };

export const withMachine =
  (client: Acquisition): Interface["withMachine"] =>
  (input, use) =>
    Effect.gen(function* () {
      const { id, idleOnly } = input;
      let followed: "start" | "stop" | undefined;

      const hold = yield* reserve(client, id).pipe(
        Effect.retry({
          while: Effect.fnUntraced(function* (error) {
            if (!idleOnly || error._tag !== "Busy" || followed === "start") {
              return false;
            }

            followed = yield* client.followBlocker(
              id,
              error,
              followed === undefined
            );

            return true;
          }),
        })
      );

      let wake: string | undefined;

      const start = Effect.gen(function* () {
        yield* hold.check;
        wake = input.requestId;

        return yield* client.startMachine({ ...input, holdId: hold.holdId });
      });

      const work = Effect.gen(function* () {
        if (idleOnly && hold.idleStopped && followed !== "start") {
          yield* start.pipe(
            Effect.catchTags({
              Busy: (error) => client.followBlocker(id, error, false),
              NotIdle: () => Effect.void,
            })
          );
        }

        const current = yield* client.getMachine({ id });

        if (current.id !== id) {
          return yield* new Internal({
            id,
            action: "getMachine",
            message: "unexpected machine reply",
          });
        }

        const machine = yield* readyOrStart(
          current,
          idleOnly ? undefined : start
        );

        if (idleOnly) {
          yield* client.renewHold({ id, holdId: hold.holdId });
        }

        wake = undefined;
        yield* hold.check;
        const value = yield* Effect.scoped(use(machine));
        yield* hold.check;

        return value;
      });

      return yield* Effect.raceFirst(
        work,
        Effect.mapError(hold.lost, (error) =>
          located(error, { requestId: wake })
        )
      );
    }).pipe(Effect.scoped);
