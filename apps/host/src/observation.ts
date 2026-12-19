import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Clock, Duration, Effect, Semaphore } from "effect";

import { stateReadWait } from "./runtime.ts";
import type { MachineState, Observed, Ref, RuntimeError } from "./runtime.ts";

const within = Duration.subtract(stateReadWait, Duration.seconds(1));

export const observation = (concurrency: number) => {
  const turns = Semaphore.makeUnsafe(concurrency);

  const pass = (until: bigint) => {
    const seen = new Map<string, MachineState>();

    const withPermit = <A, E>(read: Effect.Effect<A, E>) =>
      turns.withPermit(
        Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
          now < until ? read : Effect.never
        )
      );

    const remaining = Effect.map(Clock.monotonicTimeNanos, (now) =>
      Duration.nanos(until > now ? until - now : 0n)
    );

    const shared = <A, E>(read: Effect.Effect<A, E>) =>
      Effect.flatMap(remaining, (duration) =>
        Effect.timeoutOrElse(withPermit(read), {
          duration,
          orElse: () =>
            Effect.fail(
              new Internal({
                message: "Timed out reading shared VM state",
              })
            ),
        })
      );

    const each = <A extends Ref>(
      machines: readonly A[],
      read: (machine: A) => Effect.Effect<MachineState, RuntimeError>
    ) =>
      Effect.flatMap(remaining, (duration) =>
        Effect.forEach(
          machines,
          (machine) =>
            read(machine).pipe(
              withPermit,
              Effect.map((state) => seen.set(machine.name, state)),
              Effect.catch((error) =>
                Effect.logWarning(`read ${machine.name}: ${error.message}`)
              )
            ),
          { concurrency, discard: true }
        ).pipe(Effect.timeoutOption(duration), Effect.asVoid)
      );

    return { seen, shared, each };
  };

  return <E>(
    run: (work: ReturnType<typeof pass>) => Effect.Effect<void, E>
  ): Effect.Effect<Observed, E> =>
    Effect.flatMap(Clock.monotonicTimeNanos, (start) => {
      const work = pass(start + Duration.toNanosUnsafe(within));

      return Effect.as(run(work), work.seen);
    });
};
