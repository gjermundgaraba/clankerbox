import { describe, expect, it } from "@effect/vitest";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Logger,
  Option,
  PubSub,
  References,
} from "effect";
import { HttpServerRequest } from "effect/http";
import { TestClock } from "effect/testing";

import { driver } from "../src/driver.ts";
import type { Heard, Resource } from "../src/driver.ts";
import { Unanswered } from "../src/hosts.ts";
import type { Polled } from "../src/operations.ts";
import type {
  Advanced,
  Subject,
  Operation,
  OperationOn,
} from "../src/store.ts";
import { copyFlight, flight } from "./chart-rows.ts";

type State = "reading" | "following" | "rechecking" | "resting";

interface Row {
  readonly state: State;
}

const recheck = Duration.hours(1);

const activities = {
  reading: "read",
  following: "follow",
  rechecking: "recheck",
  resting: "none",
} as const;

const done: Polled = {
  at: "ended",
  report: { id: "op", boot: "boot", status: "done", outcome: {} },
};

const running: Polled = {
  at: "running",
  report: { id: "op", boot: "boot", status: "running", outcome: {} },
};

const written = (next: Row, moved: boolean): Advanced<Row> => ({
  at: "written",
  next,
  moved,
});

const settled = Effect.forEach(
  Array.from({ length: 100 }),
  () => Effect.yieldNow,
  {
    discard: true,
  }
);

interface Hooks {
  afterRead?: Effect.Effect<void>;
  looking?: Resource<Row, "machine">["looking"];
  polling?: Resource<Row, "machine">["polling"];
  following?: Resource<Row, "machine">["following"];
  operationOn?: (
    resource: Subject,
    name: string
  ) => Effect.Effect<Option.Option<Operation>>;
  noOperation?: boolean;
}

const harness = (start: Row | undefined, swept = false) =>
  Effect.gen(function* () {
    const counts = {
      reads: 0,
      looks: 0,
      rested: [] as Array<number | undefined>,
      polls: 0,
      heard: [] as Array<Heard["at"]>,
    };

    const held = { row: start };
    const hooks: Hooks = {};
    const writes = yield* PubSub.unbounded<"written">();

    const { drive, beginSweep, rechecking } = yield* driver<Row, "machine">(
      recheck,
      {
        chart: {
          resource: "machine",
          activityOf: (state) => activities[state],
        },
        find: () =>
          Effect.gen(function* () {
            const seen = held.row;

            counts.reads += 1;
            yield* hooks.afterRead ?? Effect.void;

            return Option.fromUndefinedOr(seen);
          }),
        store: {
          noteTransfer: () => Effect.void,
          operationOn: (resource, name) =>
            Effect.map(
              hooks.operationOn?.(resource, name) ??
                Effect.succeed(
                  hooks.noOperation === true
                    ? Option.none()
                    : Option.some(flight("stop"))
                ),
              Option.filter(
                (op): op is OperationOn<typeof resource> =>
                  op.resource === resource
              )
            ),
          watch: () =>
            Effect.map(PubSub.subscribe(writes), (subscription) =>
              Effect.asVoid(PubSub.take(subscription))
            ),
        },
        looking: (row, rested) =>
          Effect.suspend(() => {
            counts.looks += 1;
            counts.rested.push(rested);

            return (
              hooks.looking?.(row, rested) ??
              Effect.succeed(written(row, false))
            );
          }),
        polling: (row, op) =>
          Effect.suspend(() => {
            counts.polls += 1;

            return hooks.polling?.(row, op) ?? Effect.succeed(running);
          }),
        following: (row, op, heard) =>
          Effect.suspend(() => {
            counts.heard.push(heard.at);

            return hooks.following?.(row, op, heard) ?? Effect.void;
          }),
      },
      swept
    );

    return {
      counts,
      held,
      hooks,
      drive,
      beginSweep,
      rechecking,
      wrote: Effect.asVoid(PubSub.publish(writes, "written")),
    };
  });

const once = (effect: Effect.Effect<void>) => {
  let spent = false;

  return Effect.suspend(() => {
    if (spent) {
      return Effect.void;
    }

    spent = true;

    return effect;
  });
};

const silently = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Logger.layer([]));

describe("a wake", () => {
  it.effect(
    "landing as a turn comes to rest takes another turn at once, which is no recheck",
    () =>
      Effect.gen(function* () {
        const { counts, hooks, drive } = yield* harness({
          state: "rechecking",
        });

        hooks.afterRead = once(drive("dev"));

        yield* drive("dev");
        yield* settled;

        expect(counts).toMatchObject({ reads: 2, looks: 1 });
      })
  );

  it.effect("no wake leaves the loop at rest until the recheck", () =>
    Effect.gen(function* () {
      const { counts, drive } = yield* harness({ state: "rechecking" });

      yield* drive("dev");
      yield* settled;
      yield* TestClock.adjust(Duration.minutes(59));
      yield* settled;

      expect(counts).toMatchObject({ reads: 1, looks: 1 });

      yield* TestClock.adjust(Duration.minutes(1));
      yield* settled;

      expect(counts).toMatchObject({ reads: 2, looks: 2 });
    })
  );

  it.effect(
    "landing as a loop ends is kept: the request's write is read, though the turn read the row before it",
    () =>
      Effect.gen(function* () {
        const { counts, held, hooks, drive } = yield* harness({
          state: "resting",
        });

        hooks.afterRead = once(
          Effect.suspend(() => {
            held.row = { state: "reading" };

            return drive("dev");
          })
        );

        yield* drive("dev");
        yield* settled;

        expect(counts.looks).toBe(1);
      })
  );
});

describe("a swept loop", () => {
  it.effect(
    "rests until told of a reading begun after it rested, and looks with when it rested",
    () =>
      Effect.gen(function* () {
        const { counts, drive, beginSweep, rechecking } = yield* harness(
          { state: "rechecking" },
          true
        );

        yield* drive("dev");
        yield* settled;

        expect(counts).toMatchObject({ reads: 1, looks: 0 });

        const sweepId = yield* beginSweep;

        yield* rechecking("dev", sweepId);
        yield* settled;

        expect(counts).toMatchObject({ reads: 2, looks: 1, rested: [0] });
      })
  );

  it.effect(
    "isn't told of a reading begun before it rested, which may have seen its VM before the step that ended",
    () =>
      Effect.gen(function* () {
        const { counts, held, hooks, drive, beginSweep, rechecking } =
          yield* harness({ state: "following" }, true);

        let before = 0;

        hooks.following = () =>
          Effect.gen(function* () {
            before = yield* beginSweep;
            held.row = { state: "rechecking" };
          });

        yield* drive("dev");
        yield* settled;
        yield* rechecking("dev", before);
        yield* settled;

        expect(counts.looks).toBe(0);

        yield* rechecking("dev", yield* beginSweep);
        yield* settled;

        expect(counts).toMatchObject({ looks: 1, rested: [before] });
      })
  );

  it.effect(
    "looks on its own once three rechecks pass with no reading, as the sweep may fail",
    () =>
      Effect.gen(function* () {
        const { counts, drive } = yield* harness({ state: "rechecking" }, true);

        yield* drive("dev");
        yield* settled;
        yield* TestClock.adjust(Duration.minutes(179));
        yield* settled;

        expect(counts.looks).toBe(0);

        yield* TestClock.adjust(Duration.minutes(1));
        yield* settled;

        expect(counts).toMatchObject({ looks: 1, rested: [0] });
      })
  );

  it.effect("isn't started by a reading", () =>
    Effect.gen(function* () {
      const { counts, rechecking, beginSweep } = yield* harness(
        { state: "rechecking" },
        true
      );

      yield* rechecking("dev", yield* beginSweep);
      yield* settled;

      expect(counts.reads).toBe(0);
    })
  );
});

describe("a loop", () => {
  it.effect(
    "logs as its own, naming its resource and the step it follows, not the request that started it",
    () =>
      Effect.gen(function* () {
        const lines: Array<{
          readonly annotations: ReadonlyArray<readonly [string, unknown]>;
          readonly spans: readonly string[];
          readonly hasRequest: boolean;
        }> = [];

        const heard = Logger.make(({ fiber }) => {
          lines.push({
            hasRequest: Option.isSome(
              Context.getOption(
                fiber.context,
                HttpServerRequest.HttpServerRequest
              )
            ),
            annotations: Object.entries(
              fiber.getRef(References.CurrentLogAnnotations)
            ),
            spans: fiber
              .getRef(References.CurrentLogSpans)
              .map(([label]) => label),
          });
        });

        const { held, hooks, drive } = yield* harness({
          state: "following",
        }).pipe(Effect.provide(Logger.layer([heard])));

        hooks.following = () =>
          Effect.andThen(
            Effect.logWarning("heard"),
            Effect.sync(() => {
              held.row = { state: "resting" };
            })
          );

        yield* drive("dev").pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("http://localhost/"))
          ),
          Effect.annotateLogs({ "action.name": "createMachine" }),
          Effect.withLogSpan("http.span")
        );
        yield* settled;

        expect(lines).toStrictEqual([
          {
            annotations: [
              ["machine", "dev"],
              ["operation", "op"],
              ["step", "stop"],
            ],
            spans: [],
            hasRequest: false,
          },
        ]);
      })
  );

  it.effect(
    "ends at a leaf only a request moves, and a request starts another",
    () =>
      Effect.gen(function* () {
        const { counts, held, drive } = yield* harness({ state: "resting" });

        yield* drive("dev");
        yield* settled;
        yield* TestClock.adjust(Duration.hours(5));
        yield* settled;

        expect(counts).toMatchObject({ reads: 1, looks: 0 });

        held.row = { state: "reading" };
        yield* drive("dev");
        yield* settled;

        expect(counts.looks).toBe(1);
      })
  );

  it.effect("ends when its row is gone", () =>
    Effect.gen(function* () {
      const { counts, drive } = yield* harness(undefined);

      yield* drive("dev");
      yield* settled;
      yield* TestClock.adjust(Duration.hours(5));
      yield* settled;

      expect(counts.reads).toBe(1);
    })
  );

  it.effect(
    "is one per name, however requests land around one that ended, as a second would run a step twice",
    () =>
      Effect.gen(function* () {
        const { counts, held, hooks, drive } = yield* harness({
          state: "resting",
        });

        const hold = yield* Deferred.make<undefined>();

        hooks.looking = (row) =>
          Effect.as(Deferred.await(hold), written(row, false));

        yield* drive("dev");
        yield* settled;

        held.row = { state: "reading" };
        yield* drive("dev");
        yield* settled;
        yield* drive("dev");
        yield* drive("dev");
        yield* settled;

        expect(counts.looks).toBe(1);
      })
  );

  it.effect("runs beside the loops of other names", () =>
    Effect.gen(function* () {
      const { counts, hooks, drive } = yield* harness({ state: "reading" });
      const hold = yield* Deferred.make<undefined>();

      hooks.looking = (row) =>
        Effect.as(Deferred.await(hold), written(row, false));

      yield* drive("one");
      yield* drive("two");
      yield* settled;

      expect(counts.looks).toBe(2);
    })
  );

  it.effect("goes on from a read that moved its row, with no wake", () =>
    Effect.gen(function* () {
      const { counts, held, hooks, drive } = yield* harness({
        state: "reading",
      });

      hooks.looking = (row) =>
        Effect.sync(() => {
          held.row = { state: "resting" };

          return written(row, true);
        });

      yield* drive("dev");
      yield* settled;

      expect(counts).toMatchObject({ looks: 1, reads: 2 });
    })
  );

  it.effect("survives a failed turn, and takes the next at the recheck", () =>
    Effect.gen(function* () {
      const { counts, hooks, drive } = yield* silently(
        harness({ state: "reading" })
      );

      hooks.looking = () => Effect.fail(new Internal({ message: "disk full" }));

      yield* drive("dev");
      yield* settled;

      expect(counts.looks).toBe(1);

      yield* TestClock.adjust(recheck);
      yield* settled;

      expect(counts.looks).toBe(2);
    })
  );

  it.effect("survives a turn that dies, as a chart that throws", () =>
    Effect.gen(function* () {
      const { counts, hooks, drive } = yield* silently(
        harness({ state: "reading" })
      );

      hooks.looking = () => Effect.die(new Error("no such leaf"));

      yield* drive("dev");
      yield* settled;
      yield* TestClock.adjust(recheck);
      yield* settled;

      expect(counts.looks).toBe(2);
    })
  );

  it.effect(
    "a look a lease refuses looks again once the write that ends the operation holding it lands, and not before",
    () =>
      Effect.gen(function* () {
        const { counts, hooks, drive, wrote } = yield* harness({
          state: "reading",
        });

        const publish = copyFlight("publish", { id: "publish" });

        const holding = { now: true };

        hooks.looking = (row) =>
          Effect.sync(() =>
            holding.now ? { at: "busy", by: publish } : written(row, false)
          );
        hooks.operationOn = (resource, name) =>
          Effect.sync(() =>
            holding.now && resource === "copy" && name === "snap"
              ? Option.some(publish)
              : Option.none()
          );

        yield* drive("dev");
        yield* settled;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* settled;

        expect(counts.looks).toBe(1);

        yield* wrote;
        yield* settled;

        expect(counts.looks).toBe(1);

        holding.now = false;
        yield* wrote;
        yield* settled;

        expect(counts.looks).toBe(2);
      })
  );

  it.effect("a wake cuts short a wait on a lease", () =>
    Effect.gen(function* () {
      const { counts, hooks, drive } = yield* harness({ state: "reading" });
      const publish = copyFlight("publish", { id: "publish" });

      hooks.looking = () => Effect.succeed({ at: "busy", by: publish });
      hooks.operationOn = () => Effect.succeedSome(publish);

      yield* drive("dev");
      yield* settled;
      yield* drive("dev");
      yield* settled;

      expect(counts.looks).toBe(2);
    })
  );

  it.effect(
    "retries a pending read in one interval even when the sweep handles resting machines",
    () =>
      Effect.gen(function* () {
        const { counts, hooks, drive } = yield* harness(
          { state: "reading" },
          true
        );

        hooks.looking = () =>
          Effect.fail(new Unanswered({ host: "linux", message: "down" }));

        yield* drive("dev");
        yield* settled;
        yield* TestClock.adjust(Duration.minutes(59));
        yield* settled;

        expect(counts.looks).toBe(1);

        yield* TestClock.adjust(Duration.minutes(1));
        yield* settled;

        expect(counts.looks).toBe(2);
      })
  );
});

describe("following a step", () => {
  it.effect("a wake cuts the look at its host short, and looks again", () =>
    Effect.gen(function* () {
      const { counts, hooks, drive } = yield* harness({ state: "following" });
      let cut = 0;

      hooks.polling = () =>
        Effect.onInterrupt(Effect.never, () =>
          Effect.sync(() => {
            cut += 1;
          })
        );

      yield* drive("dev");
      yield* settled;

      expect([counts.polls, cut]).toStrictEqual([1, 0]);

      yield* drive("dev");
      yield* settled;

      expect([counts.polls, cut]).toStrictEqual([2, 1]);
    })
  );

  it.effect(
    "a wake never cuts short what stores a report, so it is always collected",
    () =>
      Effect.gen(function* () {
        const { counts, held, hooks, drive } = yield* harness({
          state: "following",
        });

        const stored = yield* Deferred.make<undefined>();
        let finished = false;

        hooks.polling = () => Effect.succeed(done);
        hooks.following = () =>
          Effect.gen(function* () {
            yield* Deferred.await(stored);
            finished = true;
          });

        yield* drive("dev");
        yield* settled;
        yield* drive("dev");
        yield* settled;

        expect(finished).toBe(false);

        held.row = { state: "resting" };
        yield* Deferred.succeed(stored, undefined);
        yield* settled;

        expect(finished).toBe(true);
        expect(counts.heard).toStrictEqual(["ended"]);
      })
  );

  it.effect(
    "an unreachable host is tried again within a second, or at a wake, and nothing is stored",
    () =>
      Effect.gen(function* () {
        const { counts, hooks, drive } = yield* harness({ state: "following" });

        hooks.polling = () => Effect.succeed<Polled>({ at: "unreachable" });

        yield* drive("dev");
        yield* settled;

        expect(counts.polls).toBe(1);

        yield* TestClock.adjust(Duration.seconds(1));
        yield* settled;

        expect(counts.polls).toBe(2);

        yield* drive("dev");
        yield* settled;

        expect(counts.polls).toBe(3);
        expect(counts.heard).toStrictEqual([]);
      })
  );

  it.effect(
    "a row at a step with no operation fails its turn, and waits for the recheck",
    () =>
      Effect.gen(function* () {
        const { counts, hooks, drive } = yield* silently(
          harness({ state: "following" })
        );

        hooks.noOperation = true;

        yield* drive("dev");
        yield* settled;

        expect([counts.reads, counts.polls]).toStrictEqual([1, 0]);

        yield* TestClock.adjust(recheck);
        yield* settled;

        expect([counts.reads, counts.polls]).toStrictEqual([2, 0]);
      })
  );
});
