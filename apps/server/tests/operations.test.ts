import type { Report } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Capacity } from "@gjermundgaraba/clankerbox-sdk";
import { Semaphore, Effect, Latch, Option, Schedule } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect, vi } from "vite-plus/test";

import * as Hosts from "../src/hosts.ts";
import { poll } from "../src/operations.ts";
import { machineStep } from "../src/steps.ts";
import { flight } from "./chart-rows.ts";
import { standard } from "./resources.ts";
import { clientOf, request, seed, web, withClient } from "./support.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "long operation waits leave room for a new builder and its cancellation, ordinary reads and a delete",
    () =>
      Effect.gen(function* () {
        const { client, url, host, store, machines } = yield* withClient();
        yield* seed(client);
        const { machine } = yield* client.createMachine(request);
        const asking = yield* clientOf(url, { noWait: true });

        const held = Array.from({ length: 33 }, () =>
          host.fake.holdNext("create")
        );

        const accepted = yield* Effect.forEach(
          held,
          () => asking.createMachine(request),
          { concurrency: 3 }
        );

        yield* Effect.forEach(held, (h) => h.entered, {
          concurrency: "unbounded",
        });

        const extra = host.fake.holdNext("create");
        const build = yield* asking.createSnapshot({ ...web, name: "extra" });
        yield* extra.entered;
        expect((yield* client.getCapacity()).unreported).toStrictEqual([]);
        yield* client.deleteMachine({ id: machine.id });

        const builder = (yield* store.machines).find(
          (row) => row.owner === build.id
        )!;

        yield* machines.discardBuilder(builder.name);
        yield* Effect.repeat(store.findMachine(builder.name), {
          until: Option.isNone,
          schedule: Schedule.spaced(100),
        });
        expect(yield* store.operationOn("machine", builder.name)).toStrictEqual(
          Option.none()
        );

        for (const pending of accepted) {
          expect(
            Option.isSome(
              yield* store.operationOn("machine", pending.machine.id)
            )
          ).toBe(true);
        }
      })
  );

  for (const [status, machine] of [
    ["done", { boots: 1 }],
    ["failed", { error: { _tag: "Capacity" } }],
    ["cancelled", { error: { _tag: "Internal" } }],
  ] as const) {
    it.effect(
      `a duplicate make's ${status} reply survives loss of the host and a plane restart`,
      () =>
        Effect.gen(function* () {
          const { client, url, store, host, crash, start } =
            yield* withClient();

          yield* seed(client);
          const asking = yield* clientOf(url, { noWait: true });
          const { operations, fake } = host;
          const { wait, boot } = operations;
          const release = yield* Latch.make();
          const offline = yield* Latch.make();
          const unanswered = Effect.andThen(offline.open, Effect.never);
          vi.spyOn(operations, "wait")
            .mockImplementationOnce((id) =>
              Effect.as(release.await, {
                id,
                boot,
                status: "absent",
                outcome: {},
              } as const)
            )
            .mockReturnValue(unanswered);

          const pending = yield* asking.createMachine(request);
          const name = pending.machine.id;

          const op = Option.getOrThrow(
            yield* store.operationOn("machine", name)
          );

          const row = Option.getOrThrow(yield* store.findMachine(name));

          if (status === "failed") {
            fake.failNext("admit", new Capacity({ message: "full" }));
          }

          const held =
            status === "cancelled" ? fake.holdNext("create") : undefined;

          yield* operations.run({
            id: op.id,
            boot: op.boot,
            sequence: op.sequence,
            step: yield* machineStep(store, row, op),
          });

          if (held !== undefined) {
            yield* held.entered;
            yield* operations.cancel(op.id);
          }

          expect((yield* wait(op.id)).status).toBe(status);

          vi.spyOn(operations, "collect").mockReturnValue(unanswered);
          yield* release.open;
          yield* offline.await;
          yield* crash;
          yield* host.dispose;

          const back = yield* Effect.acquireRelease(
            start(),
            (second) => second.crash
          );

          const restarted = yield* clientOf(back.url);
          expect(
            yield* restarted.getOperation({ id: pending.id })
          ).toMatchObject({
            status: "pending",
            machine: { phase: "observing", ...machine },
          });
        })
    );
  }

  it.effect(
    "only an absent wait for this operation authorizes a resend or diagnoses a restart",
    () =>
      Effect.gen(function* () {
        const op = flight("stop");
        const { id, boot, name } = op;

        const absent = { id, boot, outcome: {}, status: "absent" } as const;
        const done = { ...absent, status: "done" } as const;

        const check = Effect.fnUntraced(function* (
          wait: Report,
          sent: Report = done
        ) {
          const http = HttpClient.make((req) => {
            const reply = req.url.endsWith("/waitOperation") ? wait : sent;

            return Effect.succeed(
              HttpClientResponse.fromWeb(req, Response.json(reply))
            );
          });

          const permits = {
            wait: yield* Semaphore.make(1),
            change: yield* Semaphore.make(1),
          };

          const hosts = Hosts.make(
            Effect.die("no inventory during poll"),
            () => ({ ...permits, client: http, valid: () => true })
          );

          const result = yield* poll(hosts, op, {
            cut: false,
            step: Effect.succeed({
              _tag: "stop",
              machine: { name, instance: "1", ...standard },
            }),
          });

          return result.at;
        });

        expect(yield* check(absent, { ...done, status: "running" })).toBe(
          "running"
        );
        expect(yield* check({ ...absent, boot: "other" })).toBe("lost");
        expect(yield* check({ ...absent, id: "other" })).toBe("unreachable");
        expect(yield* check(absent, absent)).toBe("unreachable");

        for (const mismatch of [{ id: "other" }, { boot: "other" }]) {
          for (const status of ["running", "done"] as const) {
            const wrong = { ...done, status, ...mismatch };
            expect(yield* check(wrong)).toBe("unreachable");
            expect(yield* check(absent, wrong)).toBe("unreachable");
          }
        }
      })
  );
});
