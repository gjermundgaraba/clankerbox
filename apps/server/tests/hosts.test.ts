import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Capacity } from "@gjermundgaraba/clankerbox-sdk";
import { exec } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  Semaphore,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Logger,
  Result,
} from "effect";
import { HttpClient } from "effect/http";
import { expect } from "vite-plus/test";

import * as Hosts from "../src/hosts.ts";
import {
  clientOf,
  eventually,
  request,
  seed,
  sessionAt,
  restartedHost,
  running,
  withClient,
} from "./support.ts";

layer(NodeServices.layer, { excludeTestServices: true })(
  "a host's log",
  (it) => {
    it.effect(
      "a host that stops answering logs one line, whatever the machines on it and the rechecks since, and one when it answers again",
      () =>
        Effect.gen(function* () {
          const lines: string[] = [];

          const { hosts, url } = yield* running({
            recheck: Duration.millis(20),
            logger: Logger.make(({ message }) => {
              lines.push(String(message));
            }),
          });

          const [host] = hosts;
          const client = yield* clientOf(url);

          if (host === undefined) {
            throw new Error("a plane without a host");
          }

          yield* seed(client);
          lines.length = 0;
          yield* client.createMachine(request);
          yield* client.createMachine(request);
          yield* host.dispose;
          yield* eventually(
            client.listHosts(),
            ([only]) => only?.state === "unreachable"
          );
          yield* Effect.sleep(Duration.millis(200));
          yield* restartedHost(host);
          yield* eventually(Effect.succeed(lines), (seen) =>
            seen.includes("host smolvm answers again")
          );
          yield* Effect.sleep(Duration.millis(100));

          expect(
            lines.filter((line) => line.startsWith("host "))
          ).toStrictEqual([
            expect.stringMatching(/host smolvm/u),
            "host smolvm answers again",
          ]);
        })
    );

    it.effect(
      "that stops interrupts a running command without confirming its outcome and answers a new session with 503 at once",
      () =>
        Effect.gen(function* () {
          const { client, host, url } = yield* withClient();
          yield* seed(client);

          const {
            machine: { id },
          } = yield* client.createMachine(request);

          const link = yield* sessionAt(url, id);
          const began = yield* Deferred.make<undefined>();

          const cut = yield* Effect.forkChild(
            Effect.flip(
              exec(link, {
                argv: ["/bin/sh", "-c", "trap '' TERM; echo ready; sleep 30"],
                stdout: () => Deferred.succeed(began, undefined),
                stderr: () => Effect.void,
              })
            )
          );

          yield* Deferred.await(began);
          const stopping = yield* Effect.forkChild(host.dispose);

          expect(yield* Fiber.join(cut)).toMatchObject({
            _tag: "OperationInterrupted",
            outcome: "unknown",
          });

          const [took, refusal] = yield* Effect.timed(
            Effect.flip(sessionAt(url, id))
          );

          expect(Duration.toMillis(took)).toBeLessThan(1000);
          expect(refusal).toMatchObject({
            _tag: "Unavailable",
          });
          yield* Fiber.join(stopping);
        })
    );

    it.effect(
      "fences successes and refusals from an expired grant without hiding defects",
      () =>
        Effect.gen(function* () {
          const bug = new Error("a defect under the host API");
          const client = HttpClient.make(() => Effect.die(bug));
          const grant = { live: true };

          const permits = {
            wait: yield* Semaphore.make(1),
            change: yield* Semaphore.make(1),
          };

          const hosts = Hosts.make(Effect.die("no inventory"), () => ({
            ...permits,
            client,
            valid: () => grant.live,
          }));

          const exit = yield* Effect.exit(
            hosts.call("old", (api) => api.readHost({}))
          );

          expect(Result.getOrUndefined(Exit.findDefect(exit))).toBe(bug);

          for (const answer of [
            Effect.succeed(1),
            Effect.fail(new Capacity({ message: "full" })),
          ]) {
            grant.live = true;

            const late = yield* Effect.flip(
              hosts.call("old", () => {
                grant.live = false;

                return answer;
              })
            );

            expect(late._tag).toBe("Unanswered");
          }
        })
    );
  }
);
