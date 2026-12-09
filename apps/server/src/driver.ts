import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import {
  Cause,
  Duration,
  Effect,
  Latch,
  Option,
  References,
  Schedule,
} from "effect";
import type { Scope } from "effect";

import type { Activity } from "./chart.ts";
import type { Unreachable } from "./hosts.ts";
import type { Polled } from "./operations.ts";
import { notFound, readUntil } from "./store.ts";
import type {
  Advanced,
  Interface as Store,
  Lease,
  Operation,
  OperationOn,
  Watched,
} from "./store.ts";

const unreachableWait = Duration.seconds(1);

export type Heard = Exclude<Polled, { readonly at: "unreachable" }>;

type Turned = "again" | "rest" | "over";

export interface Resource<
  R extends { readonly state: string },
  K extends Lease["resource"],
> {
  readonly chart: {
    readonly resource: K;
    readonly activityOf: (state: R["state"]) => Activity;
  };
  readonly find: (name: string) => Effect.Effect<Option.Option<R>, Internal>;
  readonly store: Pick<Store, "operationOn" | "watch">;
  readonly looking: (
    row: R,
    sweepAtRest: number | undefined
  ) => Effect.Effect<Advanced<R>, Internal | Unreachable>;
  readonly polling: (
    row: R,
    op: OperationOn<K>
  ) => Effect.Effect<Polled, Internal>;
  readonly following: (
    row: R,
    op: OperationOn<K>,
    heard: Heard
  ) => Effect.Effect<void, Internal>;
}

const ended = <
  R extends { readonly state: string },
  K extends Lease["resource"],
>(
  resource: Resource<R, K>,
  by: Operation
) =>
  Effect.asVoid(
    readUntil(
      resource.store,
      by.resource,
      by.name,
      resource.store.operationOn(by.resource, by.name),
      (op) => !Option.exists(op, ({ id }) => id === by.id)
    )
  );

const looked = <
  R extends { readonly state: string },
  K extends Lease["resource"],
>(
  resource: Resource<R, K>,
  found: R,
  latch: Latch.Latch,
  sweepAtRest: number | undefined
) =>
  Effect.gen(function* () {
    const answer = yield* resource.looking(found, sweepAtRest);

    switch (answer.at) {
      case "absent": {
        return "over" as const;
      }

      case "busy": {
        yield* Effect.raceFirst(ended(resource, answer.by), latch.await);

        return "again" as const;
      }

      case "written": {
        return answer.moved ? ("again" as const) : ("rest" as const);
      }
    }
  }).pipe(
    Effect.catchTag(["Unanswered", "Incompatible", "Unsent"], () =>
      Effect.succeed("rest" as const)
    )
  );

const polledFor = <
  R extends { readonly state: string },
  K extends Lease["resource"],
>(
  resource: Resource<R, K>,
  found: R,
  op: OperationOn<K>,
  latch: Latch.Latch
) =>
  Effect.gen(function* () {
    const polled = yield* Effect.raceFirst(
      resource.polling(found, op),
      Effect.as(latch.await, { at: "woken" } as const)
    );

    switch (polled.at) {
      case "woken": {
        return;
      }

      case "unreachable": {
        yield* Effect.timeoutOption(latch.await, unreachableWait);

        return;
      }

      case "running":
      case "ended":
      case "lost": {
        yield* resource.following(found, op, polled);
      }
    }
  }).pipe(Effect.annotateLogs({ operation: op.id, step: op.kind }));

const followed = <
  R extends { readonly state: string },
  K extends Lease["resource"],
>(
  resource: Resource<R, K>,
  name: string,
  found: R,
  latch: Latch.Latch
) =>
  Effect.gen(function* () {
    const op = yield* Effect.fromOption(
      yield* resource.store.operationOn(resource.chart.resource, name),
      () =>
        new Internal({
          message: `${resource.chart.resource} ${name} is at ${found.state} with no operation`,
        })
    );

    yield* polledFor(resource, found, op, latch);
  });

const turn = <
  R extends { readonly state: string },
  K extends Lease["resource"],
>(
  resource: Resource<R, K>,
  name: string,
  latch: Latch.Latch,
  sweepAtRest: number | undefined
): Effect.Effect<Turned, Internal> =>
  Effect.gen(function* () {
    const present = yield* resource.find(name);

    if (Option.isNone(present)) {
      return "over" as const;
    }

    const found = present.value;

    switch (resource.chart.activityOf(found.state)) {
      case "read": {
        return yield* looked(resource, found, latch, undefined);
      }

      case "follow": {
        yield* followed(resource, name, found, latch);

        return "again" as const;
      }

      case "recheck": {
        return sweepAtRest === undefined
          ? ("rest" as const)
          : yield* looked(resource, found, latch, sweepAtRest);
      }

      case "none": {
        return "over" as const;
      }
    }
  });

export const recording =
  <R, E>(
    resource: Lease["resource"],
    applying: (name: string, event: E) => Effect.Effect<Advanced<R>, Internal>,
    drive: Driven["drive"]
  ) =>
  (name: string, event: E) =>
    Effect.gen(function* () {
      const answer = yield* applying(name, event);

      if (answer.at !== "written") {
        return yield* notFound(resource, name);
      }

      yield* drive(name);

      return { next: answer.next, moved: answer.moved };
    });

export const apart =
  (annotations: Readonly<Record<string, string>>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.provideService(References.CurrentLogAnnotations, annotations),
      Effect.provideService(References.CurrentLogSpans, [])
    );

export const untilRest = <E extends { readonly _tag: string }>(
  store: Pick<Store, "watch">,
  resource: Lease["resource"],
  name: string,
  bound: Duration.Duration,
  rests: Effect.Effect<boolean, E>
): Effect.Effect<void, E> =>
  readUntil(
    store,
    resource,
    name,
    rests.pipe(
      Effect.retry({
        while: ({ _tag }) => _tag === "Unavailable",
        schedule: Schedule.spaced(unreachableWait).pipe(
          Schedule.upTo({ duration: bound })
        ),
      })
    ),
    (rested) => rested,
    unreachableWait
  ).pipe(Effect.asVoid);

export const hold = <A, E>(
  store: Pick<Store, "watch">,
  resource: Watched,
  name: string,
  find: Effect.Effect<Option.Option<A>, E>,
  rests: (found: A) => boolean,
  holdSeconds: number | undefined
): Effect.Effect<void, E> =>
  holdSeconds === undefined
    ? Effect.void
    : Effect.asVoid(
        Effect.timeoutOption(
          readUntil(
            store,
            resource,
            name,
            find,
            Option.match({ onNone: () => true, onSome: rests })
          ),
          Duration.seconds(holdSeconds)
        )
      );

export interface Driven {
  readonly drive: (name: string) => Effect.Effect<void>;
  readonly beginSweep: Effect.Effect<number>;
  readonly rechecking: (name: string, sweepId: number) => Effect.Effect<void>;
}

export const sweptFallback = 3;

interface Loop {
  readonly latch: Latch.Latch;
  sweepAtRest: number;
  pendingSweep: number;
}

export const driver = <
  R extends { readonly state: string },
  K extends Lease["resource"],
>(
  recheck: Duration.Duration,
  resource: Resource<R, K>,
  swept = false
): Effect.Effect<Driven, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const loops = new Map<string, Loop>();
    let latestSweep = 0;

    const rest = swept ? Duration.times(recheck, sweptFallback) : recheck;

    const leaving = (name: string, { latch }: Loop) =>
      Effect.sync(() => {
        const woken = latch.closeUnsafe();

        if (!woken) {
          loops.delete(name);
        }

        return !woken;
      });

    const looped = (name: string, loop: Loop) =>
      Effect.gen(function* () {
        const { latch } = loop;
        let rechecked = !swept;

        for (;;) {
          yield* latch.close;

          const sweepAtTurnStart = latestSweep;

          if (rechecked) {
            loop.pendingSweep = 0;
          }

          const at = yield* turn(
            resource,
            name,
            latch,
            rechecked ? loop.sweepAtRest : undefined
          ).pipe(
            Effect.withSpan(`${resource.chart.resource}.turn`, {
              root: true,
              attributes: { [resource.chart.resource]: name },
            }),
            Effect.catchCause((cause) =>
              Effect.as(
                Effect.logError(
                  `${resource.chart.resource} ${name}'s loop failed, and runs again at the next recheck:\n${Cause.pretty(cause)}`
                ),
                "rest" as const
              )
            )
          );

          rechecked = false;

          if (at === "rest") {
            loop.sweepAtRest = sweepAtTurnStart;

            const timedOut =
              loop.pendingSweep <= loop.sweepAtRest &&
              Option.isNone(yield* Effect.timeoutOption(latch.await, rest));

            rechecked = timedOut || loop.pendingSweep > loop.sweepAtRest;
          } else if (at === "over" && (yield* leaving(name, loop))) {
            return;
          }
        }
      });

    return {
      drive: (name) =>
        Effect.suspend(() => {
          const running = loops.get(name);

          if (running !== undefined) {
            running.latch.openUnsafe();

            return Effect.void;
          }

          const loop: Loop = {
            latch: Latch.makeUnsafe(false),
            sweepAtRest: latestSweep,
            pendingSweep: 0,
          };

          loops.set(name, loop);

          return Effect.asVoid(
            Effect.forkIn(
              apart({ [resource.chart.resource]: name })(looped(name, loop)),
              scope
            )
          );
        }),
      beginSweep: Effect.sync(() => {
        latestSweep += 1;

        return latestSweep;
      }),
      rechecking: (name, sweepId) =>
        Effect.sync(() => {
          const loop = loops.get(name);

          if (
            loop !== undefined &&
            sweepId > loop.sweepAtRest &&
            sweepId > loop.pendingSweep
          ) {
            loop.pendingSweep = sweepId;
            loop.latch.openUnsafe();
          }
        }),
    };
  });
