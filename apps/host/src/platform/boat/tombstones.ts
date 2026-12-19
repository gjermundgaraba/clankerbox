import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Context, Duration, Effect, Schedule } from "effect";

import type { Handle, Interface, RuntimeError, Target } from "../../runtime.ts";
import type { Claims } from "./claims.ts";

export interface MarkedMachine {
  readonly instance: string;
  readonly handle: Handle;
}

export type Found = Omit<Interface, "delete"> & {
  readonly delete: (machine: Target) => Effect.Effect<void, RuntimeError>;
};

export const SweepEvery = Context.Reference<Duration.Duration>(
  "@clankerbox/host/platform/boat/tombstones/SweepEvery",
  { defaultValue: () => Duration.seconds(30) }
);

interface Options {
  readonly claims: Claims;
  readonly marked: Effect.Effect<readonly MarkedMachine[], RuntimeError>;
}

export const tombstoned = <
  R extends Pick<Found, "make" | "delete"> & {
    readonly traits: Pick<RuntimeTraits, "runtime">;
  },
>(
  runtime: R,
  { claims, marked }: Options
) => {
  const provider = runtime.traits.runtime;
  let undeleted = new Set<string>();

  const swept = (
    machine: MarkedMachine,
    failed: Set<string>
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const { instance, handle } = machine;
      const what = `machine ${instance} (${handle})`;

      return runtime.delete({ name: instance, instance, handle }).pipe(
        Effect.tap(() =>
          Effect.logInfo(
            `sweep: deleted ${what}, which landed at ${provider} after its delete`
          )
        ),
        Effect.catch((error) => {
          failed.add(instance);

          return undeleted.has(instance)
            ? Effect.logDebug(
                `sweep: still couldn't delete ${what}: ${error.message}`
              )
            : Effect.logWarning(
                `sweep: couldn't delete ${what}, which landed at ${provider} after its delete, so each sweep tries again: ${error.message}`
              );
        })
      );
    });

  const sweep = Effect.gen(function* () {
    if (!(yield* claims.anyRetired)) {
      return;
    }

    const failed = new Set<string>();
    yield* Effect.forEach(
      yield* marked,
      (machine) =>
        Effect.flatMap(claims.retired(machine.instance), (retired) =>
          retired ? swept(machine, failed) : Effect.void
        ),
      { concurrency: 4, discard: true }
    );
    undeleted = failed;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `sweep: couldn't sweep what landed at ${provider} after its delete, so the next sweep tries again: ${error.message}`
      )
    ),
    Effect.catchDefect((defect) =>
      Effect.logError(
        `sweep: a sweep of what landed at ${provider} after its delete died, so the next sweep tries again`,
        defect
      )
    )
  );

  const make: Interface["make"] = Effect.fnUntraced(
    function* (machine, origin) {
      if (yield* claims.retired(machine.instance)) {
        return yield* new Internal({
          message: `make ${machine.name}: this host deleted instance ${machine.instance} already, and makes no instance it deleted again`,
        });
      }

      return yield* runtime.make(machine, origin);
    }
  );

  const remove: Interface["delete"] = ({ handle, ...machine }) =>
    Effect.andThen(
      handle === undefined
        ? Effect.void
        : runtime.delete({ ...machine, handle }),
      claims.bury(machine.instance)
    );

  return { runtime: { ...runtime, make, delete: remove }, sweep };
};

export const rented = (runtime: Found, options: Options) =>
  Effect.gen(function* () {
    const kept = tombstoned(runtime, options);

    yield* Effect.forkScoped(
      Effect.repeat(kept.sweep, Schedule.spaced(yield* SweepEvery))
    );

    return kept.runtime;
  });
