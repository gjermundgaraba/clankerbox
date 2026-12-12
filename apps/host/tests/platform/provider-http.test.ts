import { describe, it } from "@effect/vitest";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Deferred, Duration, Effect, Exit, Fiber, Redacted } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import {
  askedAgain,
  Busy,
  sender,
  sentUntilHeld,
  Unanswered,
  untilRest,
} from "../../src/platform/provider-http.ts";

const counted = <E>(failure: () => E) => {
  let sends = 0;

  return {
    call: Effect.suspend(() => {
      sends += 1;

      return Effect.fail(failure());
    }),
    sends: () => sends,
  };
};

describe("a provider's call asked again", () => {
  it.effect(
    "is sent six times in all while it is lost, if idempotent, or asked to be waited out",
    () =>
      Effect.gen(function* () {
        const busy = counted(
          () => new Busy({ message: "wait", wait: Duration.seconds(1) })
        );

        const lost = counted(() => new Unanswered({ message: "lost" }));
        const retried = askedAgain("idempotent");

        const ended = yield* Effect.forkChild(
          Effect.all([
            Effect.exit(retried(busy.call)),
            Effect.exit(retried(lost.call)),
          ]),
          { startImmediately: true }
        );

        yield* TestClock.adjust("10 minutes");

        expect(ended.pollUnsafe()).toBeDefined();
        expect([busy.sends(), lost.sends()]).toStrictEqual([6, 6]);
      })
  );

  it.effect(
    "is sent again a quarter second after the first, then half a second, backing off",
    () =>
      Effect.gen(function* () {
        const lost = counted(() => new Unanswered({ message: "lost" }));

        yield* Effect.forkChild(
          Effect.exit(askedAgain("idempotent")(lost.call)),
          { startImmediately: true }
        );

        const sends = [lost.sends()];

        for (const step of [
          "249 millis",
          "1 millis",
          "499 millis",
          "1 millis",
        ] as const) {
          yield* TestClock.adjust(step);
          sends.push(lost.sends());
        }

        expect(sends).toStrictEqual([1, 1, 2, 2, 3]);
      })
  );

  it.effect(
    "is sent once when its answer is lost and it isn't idempotent",
    () =>
      Effect.gen(function* () {
        const lost = counted(() => new Unanswered({ message: "lost" }));

        const ended = yield* Effect.exit(askedAgain("once")(lost.call));

        expect([Exit.isFailure(ended), lost.sends()]).toStrictEqual([true, 1]);
      })
  );
});

describe("a read until rest", () => {
  it.effect(
    "reads a poll apart, answers what it read at rest, and fails its late error once its cap passes without rest",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const late = new Internal({ message: "late" });

        const rest = {
          poll: Duration.seconds(1),
          within: Duration.seconds(5),
          late: () => late,
        };

        const resting = yield* Effect.forkChild(
          untilRest(
            Effect.sync(() => {
              reads += 1;

              return reads;
            }),
            (read) => read === 3,
            rest
          ),
          { startImmediately: true }
        );

        const moving = yield* Effect.forkChild(
          untilRest(Effect.succeed(0), (read) => read === 1, rest),
          { startImmediately: true }
        );

        const seen = [reads];

        yield* TestClock.adjust("999 millis");
        seen.push(reads);
        yield* TestClock.adjust("2 seconds");
        const before = moving.pollUnsafe();
        yield* TestClock.adjust("3 seconds");

        expect([seen, resting.pollUnsafe(), before]).toStrictEqual([
          [1, 1],
          Exit.succeed(3),
          undefined,
        ]);
        expect(moving.pollUnsafe()).toStrictEqual(Exit.fail(late));
      })
  );
});

describe("a change sent until it holds", () => {
  it.effect(
    "is sent three times in all while each answer is lost and the resource rests without it",
    () =>
      Effect.gen(function* () {
        const lost = counted(() => new Unanswered({ message: "lost" }));
        let reads = 0;

        const ended = yield* Effect.exit(
          sentUntilHeld({
            send: lost.call,
            rested: Effect.sync(() => {
              reads += 1;

              return "old";
            }),
            holds: (found) => found === "new",
            unheld: (found) => `holds ${found}`,
          })
        );

        expect([ended, lost.sends(), reads]).toStrictEqual([
          Exit.fail("holds old"),
          3,
          3,
        ]);
      })
  );

  it.effect("is sent once when the resource holds it after a lost answer", () =>
    Effect.gen(function* () {
      const lost = counted(() => new Unanswered({ message: "lost" }));

      const ended = yield* Effect.exit(
        sentUntilHeld({
          send: lost.call,
          rested: Effect.succeed("new"),
          holds: (found) => found === "new",
          unheld: (found) => `holds ${found}`,
        })
      );

      expect([Exit.isSuccess(ended), lost.sends()]).toStrictEqual([true, 1]);
    })
  );
});

describe("a send to a provider", () => {
  it.effect("an interrupt in flight ends it only once its answer is read", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<undefined>();
      const answer = yield* Deferred.make<undefined>();
      let read = false;

      const send = sender<never>(
        HttpClient.make((request) =>
          Effect.andThen(
            Deferred.succeed(reached, undefined),
            Effect.as(
              Deferred.await(answer),
              HttpClientResponse.fromWeb(request, Response.json({}))
            )
          )
        ),
        "http://provider.test",
        Effect.succeed(Redacted.make("key")),
        () => Effect.die("refused")
      );

      const sending = yield* Effect.forkChild(
        send(HttpClientRequest.post("/stop"), "change", "once", () =>
          Effect.sync(() => {
            read = true;
          })
        )
      );

      yield* Deferred.await(reached);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(sending));
      yield* Effect.yieldNow;
      const cutBeforeAnswer = interrupting.pollUnsafe();
      yield* Deferred.succeed(answer, undefined);
      yield* Fiber.join(interrupting);

      expect([cutBeforeAnswer, read]).toStrictEqual([undefined, true]);
    })
  );
});
