import { it } from "@effect/vitest";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Clock, Duration, Effect, Exit, Fiber, Layer, Result } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  Client,
  Conflict,
  HoldLost,
  Internal,
  NotFound,
  readTimeout,
  replyTimeout,
  retryable,
  ScriptFailed,
  Unavailable,
  version,
} from "../src/index.ts";
import type {
  ClankerboxError,
  MachineOperation,
  SnapshotRequest,
  OperationResult,
} from "../src/index.ts";
import { elapsing, ticking } from "./clock.ts";
import {
  machine,
  pending,
  Silent,
  stubServer,
  snapshot,
  transport,
} from "./stub-server.ts";
import type { Endpoint, StubServer, StubServerOptions } from "./stub-server.ts";
import { callerToken } from "./tls.ts";

const stubs: StubServer[] = [];

const server = (options?: StubServerOptions) => {
  const stub = stubServer({ snapshots: [snapshot("web")], ...options });

  stubs.push(stub);

  return stub;
};

const url = "https://cbx.test:8484";

const withClient = <A, E>(
  endpoint: Endpoint,
  use: (client: Client.Interface) => Effect.Effect<A, E>,
  options?: Client.Options
) =>
  Effect.flatMap(Client.make({ url, token: callerToken }, options), use).pipe(
    Effect.provide(transport(new Map([[new URL(url).origin, endpoint]])))
  );

const stoppedDev = machine("dev", { state: "stopped", desired: "stopped" });

const clocked = <A, E>(wait: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const answer = yield* ticking(wait);
    const ended = yield* Clock.currentTimeMillis;

    return { answer, elapsed: Duration.millis(ended - started) };
  });

const sizes = { cpu: 4, memoryMiB: 8192, diskGiB: 80 };
const spec = { snapshot: "web", ...sizes };

const webBuild: SnapshotRequest = {
  name: "web",
  source: { type: "base", name: "ubuntu", platform: "linux" },
  build: { script: "#!/bin/sh\n" },
  ...sizes,
};

const scriptFailed = new ScriptFailed({
  message: "preparation exited 1",
  script: "preparation",
});

describe("client", () => {
  afterEach(async () => {
    await Promise.all(
      stubs.splice(0).map(async (stub) => {
        await stub.dispose();
      })
    );
  });

  describe("withMachine", () => {
    it.effect(
      "a resume past the confirmed lifetime cannot report success before renewal wakes",
      () =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          let suspended = 0;

          const stub = server({
            machines: [machine("dev", { startup: { _tag: "ready" } })],
          });

          const failure = yield* withClient(stub, (client) =>
            Effect.flip(
              client.withMachine({ id: "dev" }, () =>
                Effect.sync(() => {
                  suspended = 180_000;
                })
              )
            )
          ).pipe(
            Effect.provideService(Clock.Clock, {
              sleep: (delay) => clock.sleep(delay),
              currentTimeMillis: clock.currentTimeMillis,
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              currentTimeMillisUnsafe: () =>
                clock.currentTimeMillisUnsafe() + suspended,
            })
          );

          expect(failure._tag).toBe("HoldLost");
        })
    );

    it.effect(
      "loss while waiting on a wake reports the saved request instead of entering the block even with noWait",
      () =>
        Effect.gen(function* () {
          const stub = server({
            machines: [stoppedDev],
            refuse: { renewHold: new HoldLost({ message: "displaced" }) },
          });

          stub.scriptCommand("command-1", [pending("starting")]);

          const error = yield* ticking(
            withClient(
              stub,
              (client) =>
                Effect.flip(
                  client.withMachine({ id: "dev", requestId: "wake" }, () =>
                    Effect.die("unexpected work")
                  )
                ),
              { noWait: true }
            ),
            "1 second"
          );

          expect(error).toMatchObject({ _tag: "HoldLost", requestId: "wake" });
        })
    );

    it.effect(
      "a lost reservation never enters work or claims a wake was recorded",
      () =>
        Effect.gen(function* () {
          const silent = new Silent();

          const timeout = Duration.millis(50);

          const error = yield* elapsing(
            timeout,
            withClient(
              silent,
              (client) =>
                Effect.flip(
                  client.withMachine({ id: "dev" }, () =>
                    Effect.die("unexpected work")
                  )
                ),
              { timeout }
            ),
            silent.reached
          );

          expect(error).toMatchObject({
            _tag: "Unavailable",
            action: "holdMachine",
            id: "dev",
            readOnly: false,
          });
          expect(error.requestId).toBeUndefined();
        })
    );

    it.effect(
      "nested blocks release only their hold, including on work failure and hold loss in cleanup",
      () =>
        Effect.gen(function* () {
          const dev = machine("dev", { startup: { _tag: "ready" } });
          const stub = server({ machines: [dev] });

          const endpoints = new Map<string, Endpoint>([
            [new URL(url).origin, stub],
          ]);

          const connect = (to: Endpoint) =>
            endpoints.set(new URL(url).origin, to);

          const run = Effect.gen(function* () {
            const client = yield* Client.make({ url, token: callerToken });

            return yield* client.withMachine({ id: dev.id }, () =>
              Effect.gen(function* () {
                const outer = stub.reservations();
                expect(outer).toHaveLength(1);
                yield* Effect.flip(
                  client.withMachine({ id: dev.id }, () =>
                    Effect.gen(function* () {
                      expect(stub.reservations()).toHaveLength(2);

                      return yield* Effect.fail("work failed");
                    })
                  )
                );
                expect(stub.reservations()).toStrictEqual(outer);
                connect("down");
                yield* Effect.sleep("80 seconds");
                connect(stub);
                yield* Effect.sleep("2 minutes");
                yield* Effect.addFinalizer(() =>
                  Effect.gen(function* () {
                    connect("down");
                    yield* Effect.sleep("4 minutes");
                    connect(stub);
                  })
                );
              })
            );
          }).pipe(Effect.provide(transport(endpoints)));

          const result = yield* ticking(Effect.flip(run), "5 seconds");
          expect(result).toMatchObject({ _tag: "HoldLost", id: "dev" });
          expect(stub.reservations()).toStrictEqual([]);
        })
    );
  });

  describe("one URL", () => {
    it.effect("a server URL that isn't a URL is Invalid", () =>
      Effect.gen(function* () {
        for (const bad of [
          "//cbx.test:8484/",
          "not a url",
          "http://127.0.0.1",
          "http://100.64.0.1",
          "http://[::1]",
        ]) {
          const error = yield* Effect.flip(
            Client.make({ url: bad, token: callerToken })
          ).pipe(Effect.provide(transport(new Map())));

          expect(error._tag, bad).toBe("Invalid");
          expect(error.message).toContain("the server URL");
        }
      })
    );

    it.effect("the lists, hosts and capacity are what the server reports", () =>
      Effect.gen(function* () {
        const stub = server({
          machines: [machine("dev")],
          capacity: {
            usage: [{ host: "linux", resource: "cpu", used: 2 }],
            unreported: [
              {
                host: "mac",
                state: "unreachable",
                problem: "host mac: refused",
              },
            ],
          },
        });

        const seen = yield* withClient(stub, (client) =>
          Effect.all({
            machines: client.listMachines(),
            hosts: client.listHosts(),
            capacity: client.getCapacity(),
          })
        );

        expect(seen.machines.map(({ id }) => id)).toStrictEqual(["dev"]);
        expect(seen.hosts).toMatchObject([{ state: "up", bases: ["ubuntu"] }]);
        expect(seen.capacity.unreported).toStrictEqual([
          { host: "mac", state: "unreachable", problem: "host mac: refused" },
        ]);
      })
    );

    it.effect("every call kind sends the SDK's version", () =>
      Effect.gen(function* () {
        const stub = server();

        yield* withClient(stub, (client) =>
          Effect.gen(function* () {
            yield* client.listHosts();
            yield* client.listMachines();
            yield* client.getCapacity();

            const {
              machine: { id },
            } = yield* client.createMachine(spec);

            yield* client.getMachine({ id });
            yield* client.startMachine({ id });
            yield* client.retryMachine({ id });
            yield* client.stopMachine({ id });
            yield* client.resizeMachine({ id, ...sizes });
            const op = yield* client.createSnapshot(webBuild);
            yield* client.getOperation({ id: op.id });
            yield* client.listSnapshots();
            yield* client.getSnapshot({ id: "web" });
            yield* client.deleteSnapshot({ id: "web" });
            yield* client.deleteMachine({ id });
          })
        );

        expect(stub.calls).toContain("snapshot.get");
        expect(stub.versions).toStrictEqual(stub.calls.map(() => version));
      })
    );

    it.effect("labels go with a create, and a list takes a filter", () =>
      Effect.gen(function* () {
        const stub = server();
        const labels = { app: "web", env: "ci" };

        const seen = yield* withClient(stub, (client) =>
          Effect.gen(function* () {
            yield* client.createMachine({ ...spec, labels });
            yield* client.createMachine(spec);

            return {
              web: yield* client.listMachines({ labels: { app: "web" } }),
              prod: yield* client.listMachines({
                labels: { app: "web", env: "prod" },
              }),
              all: yield* client.listMachines(),
            };
          })
        );

        expect(stub.creates).toStrictEqual([{ ...spec, labels }, spec]);
        expect(seen.web).toMatchObject([
          { id: "m-1", origin: { type: "snapshot", name: "web" }, ...sizes },
        ]);
        expect(seen.prod).toStrictEqual([]);
        expect(seen.all.map(({ id }) => id)).toStrictEqual(["m-1", "m-2"]);
        expect(seen.all[0]?.labels).toStrictEqual(labels);
        expect(seen.all[1]).not.toHaveProperty("labels");
      })
    );
  });

  describe("errors", () => {
    it.effect(
      "the server's error comes back naming the action and the ID",
      () =>
        Effect.gen(function* () {
          const error = yield* withClient(server(), (client) =>
            Effect.flip(client.getMachine({ id: "gone" }))
          );

          expect(error._tag).toBe("NotFound");
          expect(error).toMatchObject({ action: "getMachine", id: "gone" });
          expect(error).not.toHaveProperty("host");
        })
    );

    it.effect(
      "a base no host offers is NotOffered naming the base, and nothing made",
      () =>
        Effect.gen(function* () {
          const error = yield* withClient(
            server({ bases: ["macos"] }),
            (client) => Effect.flip(client.createSnapshot(webBuild))
          );

          expect(error._tag).toBe("NotOffered");
          expect(error).toMatchObject({
            action: "createSnapshot",
            id: "web",
            base: "ubuntu",
          });
          expect(error).not.toHaveProperty("made");
        })
    );

    it.effect(
      "a malformed ID is Invalid naming the action and sends nothing",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.startMachine({ id: "not an id" }))
          );

          expect(error._tag).toBe("Invalid");
          expect(error).toMatchObject({ action: "startMachine" });
          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "create rejects undeclared fields and malformed label keys before sending",
      () =>
        Effect.gen(function* () {
          const stub = server();

          yield* withClient(stub, (client) =>
            Effect.gen(function* () {
              const typo = { ...spec, hook: "private-value" };
              const error = yield* Effect.flip(client.createMachine(typo));

              expect(error).toMatchObject({
                _tag: "Invalid",
                action: "createMachine",
              });
              expect(JSON.stringify(error)).not.toContain(typo.hook);

              const label = yield* Effect.flip(
                client.createMachine({
                  ...spec,
                  labels: { "Bad Key": "x" },
                })
              );

              expect(label._tag).toBe("Invalid");
              expect(label.message).toContain('"Bad Key"');
            })
          );

          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "no submission silently loses a build step or a private variable during encoding",
      () =>
        Effect.gen(function* () {
          const stub = server();

          yield* withClient(stub, (client) =>
            Effect.gen(function* () {
              const marker = "private-input";
              const old = { ...webBuild, setup: { script: marker } };
              const typo = { ...webBuild, beforeSnapShot: { script: marker } };
              const extra = { script: marker, timeout: 30 };
              const typoEnv = { evn: { TOKEN: marker } };
              const misspelled = { id: "dev", ...typoEnv };

              const calls: Array<
                Effect.Effect<OperationResult | "absent", ClankerboxError>
              > = [
                client.createSnapshot(old),
                client.createSnapshot(typo),
                client.createSnapshot({ ...webBuild, build: extra }),
                client.createSnapshot({ ...webBuild, beforeSnapshot: extra }),
                client.createMachine({ ...spec, ...typoEnv }),
                client.startMachine(misspelled),
                client.retryMachine(misspelled),
                client.stopMachine(misspelled),
                client.deleteMachine(misspelled),
                client.resizeMachine({ ...misspelled, ...sizes }),
              ];

              for (const call of calls) {
                const error = yield* Effect.flip(call);
                expect(error._tag).toBe("Invalid");
                expect(JSON.stringify(error)).not.toContain(marker);
              }
            })
          );

          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "the built-in Unavailable on the wire is the SDK's Unavailable, readOnly: a refusal that made nothing, so it can be retried",
      () =>
        Effect.gen(function* () {
          const stub = server({
            refuse: {
              createMachine: new Action.Unavailable({
                message: "no host answered",
              }),
            },
          });

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.createMachine(spec))
          );

          expect(error).toStrictEqual(
            new Unavailable({
              message: "no host answered",
              requestId: error.requestId!,
              readOnly: true,
              action: "createMachine",
            })
          );
          expect(retryable(error)).toBe(true);
          expect(stub.calls).toStrictEqual(["machine.create"]);
        })
    );

    it.effect(
      "a name that is taken is Conflict about the name, and names nothing made",
      () =>
        Effect.gen(function* () {
          const stub = server({
            refuse: {
              createSnapshot: new Conflict({ message: "web busy", id: "web" }),
            },
          });

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.createSnapshot(webBuild))
          );

          expect(error._tag).toBe("Conflict");
          expect(error).toMatchObject({ id: "web" });
          expect(error).not.toHaveProperty("made");
        })
    );

    it.effect(
      "a defect that isn't the HTTP client's dies of it, not read as an answer",
      () =>
        Effect.gen(function* () {
          const bug = new Error("a bug under the client");

          const exit = yield* Effect.exit(
            Effect.flatMap(Client.make({ url, token: callerToken }), (client) =>
              client.stopMachine({ id: "dev" })
            ).pipe(
              Effect.provide(
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make(() => Effect.die(bug))
                )
              )
            )
          );

          expect(Result.getOrUndefined(Exit.findDefect(exit))).toBe(bug);
        })
    );
  });

  it.effect(
    "saveHooks refuses extra fields before encoding instead of replacing the set without them",
    () =>
      withClient(server(), (client) =>
        Effect.gen(function* () {
          const name = "api";
          const start = { argv: ["serve"], timeoutSeconds: 30 } as const;
          const marker = "rejected-value";

          yield* client.saveHooks({ name, start });

          const typo = { name, strat: start };

          const extra = {
            name,
            requestId: "edit",
            start: { ...start, env: { key: marker } },
          };

          for (const [field, input] of [
            ["strat", typo],
            ["start.env", extra],
          ] as const) {
            const error = yield* Effect.flip(client.saveHooks(input));

            expect(error._tag).toBe("Invalid");
            expect(error.message).toContain(field);
            expect(error.message).not.toContain(marker);
          }

          expect(yield* client.getHooks({ id: name })).toStrictEqual({
            name,
            start,
          });
        })
      )
  );

  describe("no reply", () => {
    it.effect(
      "a lost create reply has a request ID for lookup and is not retried",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const error = yield* withClient({ lost: stub }, (client) =>
            Effect.flip(client.createMachine(spec))
          );

          expect(error._tag).toBe("Unavailable");
          expect(retryable(error)).toBe(false);
          expect(error.message).toContain("may have run");
          expect(error).toMatchObject({ readOnly: false });
          expect(error).not.toHaveProperty("made");
          expect(stub.held()).toStrictEqual(["m-1"]);
          const { requestId } = error;
          expect.assert(requestId !== undefined);
          expect(
            yield* withClient(stub, (client) =>
              client.lookupRequest({ requestId })
            )
          ).toMatchObject({ machine: { id: "m-1" } });
          expect(stub.calls).toStrictEqual([
            "machine.create",
            "request.lookup",
          ]);
        })
    );

    it.effect(
      "a lost build or hook save reply carries the generated request ID for read-only recovery",
      () =>
        Effect.gen(function* () {
          for (const [call, receipt] of [
            ["snapshot.create", { id: "op-1" }],
            ["hooks.save", { savedHooks: "api" }],
          ] as const) {
            const stub = server();

            const lost = yield* withClient({ lost: stub }, (client) =>
              Effect.flip(
                call === "hooks.save"
                  ? Effect.asVoid(client.saveHooks({ name: "api" }))
                  : Effect.asVoid(client.createSnapshot(webBuild))
              )
            );

            expect(lost).toMatchObject({
              _tag: "Unavailable",
              readOnly: false,
            });
            const { requestId } = lost;
            expect.assert(requestId !== undefined);
            expect(lost.message).toContain(requestId);

            const recovered = yield* withClient(stub, (client) =>
              client.lookupRequest({ requestId })
            );

            expect(recovered).toMatchObject(receipt);
            expect(stub.calls).toStrictEqual([call, "request.lookup"]);
          }
        })
    );

    it.effect(
      "a read that can't reach the server is Unavailable and retryable",
      () =>
        Effect.gen(function* () {
          const error = yield* withClient("down", (client) =>
            Effect.flip(client.getMachine({ id: "dev" }))
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain(url);
          expect(retryable(error)).toBe(true);
        })
    );

    it.effect(
      "a read the control plane's stop cuts is Unavailable and retryable",
      () =>
        Effect.gen(function* () {
          const stub = server();
          stub.scriptCommand("command-1", ["cut"]);

          const error = yield* withClient(
            stub,
            (client) =>
              Effect.gen(function* () {
                const { id } = yield* client.createMachine(spec);

                return yield* Effect.flip(client.getOperation({ id }));
              }),
            { noWait: true }
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain(url);
          expect(retryable(error)).toBe(true);
        })
    );

    it.effect(
      "a proxy's 502, 503 or 504 is a control plane that didn't answer: a read is retryable, a mutation may have run",
      () =>
        Effect.gen(function* () {
          for (const gateway of [502, 503, 504] as const) {
            const read = yield* withClient({ gateway }, (client) =>
              Effect.flip(client.getMachine({ id: "dev" }))
            );

            const made = yield* withClient({ gateway }, (client) =>
              Effect.flip(client.createMachine(spec))
            );

            expect(read._tag, `${gateway}`).toBe("Unavailable");
            expect(retryable(read), `${gateway}`).toBe(true);
            expect(made, `${gateway}`).toMatchObject({
              _tag: "Unavailable",
              readOnly: false,
            });
            expect(made.message).toContain("may have run");
          }
        })
    );

    it.effect("a proxy's other answer is Internal", () =>
      Effect.gen(function* () {
        const error = yield* withClient({ gateway: 500 }, (client) =>
          Effect.flip(client.getMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Internal");
      })
    );

    it.effect(
      "a read that outlasts the reply timeout is Unavailable and retryable",
      () =>
        Effect.gen(function* () {
          const silent = new Silent();

          const error = yield* elapsing(
            "50 millis",
            withClient(
              silent,
              (client) => Effect.flip(client.getMachine({ id: "dev" })),
              { replyTimeout: Duration.millis(50) }
            ),
            silent.reached
          );

          expect(error._tag).toBe("Unavailable");
          expect(retryable(error)).toBe(true);
          expect(silent.aborted).toBe(1);
        })
    );

    it.effect(
      "a mutation that outlasts the reply timeout is a lost reply with its request ID",
      () =>
        Effect.gen(function* () {
          const silent = new Silent();

          const error = yield* elapsing(
            "50 millis",
            withClient(
              silent,
              (client) => Effect.flip(client.createMachine(spec)),
              { replyTimeout: Duration.millis(50) }
            ),
            silent.reached
          );

          expect(error._tag).toBe("Unavailable");
          expect(retryable(error)).toBe(false);
          expect(error.message).toContain("timed out after 50ms");
          expect(error.message).toContain("may have run: look up request");
        })
    );

    it.effect(
      "a reply is waited for past the control plane's wait on a host, and the wait's timeout doesn't bound it",
      () =>
        Effect.gen(function* () {
          const error = yield* withClient(
            new Silent(),
            (client) =>
              Effect.gen(function* () {
                const read = yield* Effect.forkChild(
                  Effect.flip(client.getMachine({ id: "dev" }))
                );

                yield* Effect.yieldNow;
                yield* TestClock.adjust(readTimeout);

                expect(read.pollUnsafe()).toBeUndefined();

                yield* TestClock.adjust(
                  Duration.subtract(replyTimeout, readTimeout)
                );

                return yield* Fiber.join(read);
              }),
            { timeout: Duration.millis(50) }
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain(
            `timed out after ${Duration.format(replyTimeout)}`
          );
        })
    );
  });

  describe("a mutation's timeout", () => {
    it.effect(
      "bounds the reply and the wait together, so a slow reply leaves the wait only what is left",
      () =>
        Effect.gen(function* () {
          const stub = server({
            answerAfter: { createMachine: Duration.seconds(10) },
          });

          stub.scriptCommand("command-1", [pending("starting")]);

          const { answer, elapsed } = yield* clocked(
            withClient(
              stub,
              (client) => Effect.flip(client.createMachine(spec)),
              { timeout: Duration.seconds(20) }
            )
          );

          expect(Duration.toSeconds(elapsed)).toBe(20);
          expect(answer).toMatchObject({
            _tag: "Unavailable",
            readOnly: false,
            made: "m-1",
          });
          expect(answer.message).toContain("didn't rest within 20s");
        })
    );

    it.effect(
      "bounds a reply that never comes, which may have run, though the reply timeout is longer",
      () =>
        Effect.gen(function* () {
          const error = yield* withClient(
            new Silent(),
            (client) =>
              Effect.gen(function* () {
                const create = yield* Effect.forkChild(
                  Effect.flip(client.createMachine(spec))
                );

                yield* Effect.yieldNow;
                yield* TestClock.adjust(Duration.seconds(5));

                return yield* Fiber.join(create);
              }),
            { timeout: Duration.seconds(5) }
          );

          expect(
            Duration.isGreaterThan(replyTimeout, Duration.seconds(5))
          ).toBe(true);
          expect(error).toMatchObject({
            _tag: "Unavailable",
            readOnly: false,
          });
          expect(error.message).toContain(
            "(its timeout of 5s ran out); the action may have run"
          );
        })
    );
  });

  describe("the wait on a machine", () => {
    it.effect(
      "a replay uses the saved result even if operation reads are unavailable",
      () =>
        Effect.gen(function* () {
          const input = { ...spec, requestId: "replay" };

          const replayOf = (result: MachineOperation) =>
            server({
              replay: { requestId: input.requestId, result },
              refuse: {
                getOperation: new Action.Unavailable({
                  message: "reads unavailable",
                }),
              },
            });

          const saved = {
            id: "operation",
            command: "create",
            machine: machine("dev"),
            status: "succeeded",
          } as const;

          expect(
            yield* withClient(replayOf(saved), (client) =>
              client.createMachine(input)
            )
          ).toStrictEqual(saved);

          const failed = {
            ...saved,
            status: "failed",
            error: new Internal({
              message: "failed to prepare",
              action: "prepare",
              operationId: "host-step",
              requestId: "host-request",
            }),
          } as const;

          const replay = replayOf(failed);
          expect(
            yield* withClient(replay, (client) =>
              Effect.flip(client.createMachine(input))
            )
          ).toMatchObject({
            _tag: "Internal",
            message: failed.error.message,
            action: "createMachine",
            requestId: input.requestId,
            operationId: saved.id,
            id: "dev",
            made: "dev",
          });
          expect(
            yield* withClient(replay, (client) => client.createMachine(input), {
              noWait: true,
            })
          ).toStrictEqual(failed);
        })
    );
    it.effect(
      "a mutation answers with the first rest it reads, sleeping for nothing",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const made = yield* withClient(stub, (client) =>
            client.createMachine(spec)
          );

          expect(made.machine).toMatchObject({
            id: "m-1",
            state: "running",
            desired: "running",
            phase: "settled",
          });
          expect(stub.calls).toStrictEqual([
            "machine.create",
            "machine.operation",
          ]);
          yield* withClient(stub, (client) =>
            client.stopMachine({ id: made.machine.id })
          );
          expect(
            yield* withClient(stub, (client) =>
              client.getOperation({ id: made.id })
            )
          ).toStrictEqual(made);
        })
    );

    it.effect(
      "a wait on a machine or a build holds each of its reads on the server, and reads again as soon as one answers, sleeping for nothing",
      () =>
        Effect.gen(function* () {
          const stub = server({ machines: [stoppedDev] });

          stub.scriptCommand("command-1", [pending("starting"), "succeeded"]);

          const answers = yield* withClient(stub, (client) =>
            Effect.all([
              client.startMachine({ id: "dev" }),
              client.createSnapshot(webBuild),
            ])
          );

          expect([answers.map(({ id }) => id), stub.holds]).toStrictEqual([
            ["command-1", "op-1"],
            [5, 5, 5],
          ]);
        })
    );

    it.effect(
      "a resize rests at the sizes, under what the machine was asked to be",
      () =>
        Effect.gen(function* () {
          const stub = server({
            machines: [
              machine("dev", { state: "stopped", desired: "stopped" }),
            ],
          });

          stub.scriptCommand("command-1", [pending("resizing"), "succeeded"]);

          const resized = yield* ticking(
            withClient(stub, (client) =>
              client.resizeMachine({ id: "dev", ...sizes })
            )
          );

          expect(resized.machine).toMatchObject({ cpu: 4, state: "stopped" });
        })
    );

    it.effect(
      "a failed command on a settled machine answers the operation’s error",
      () =>
        Effect.gen(function* () {
          const stub = server({ machines: [machine("dev")] });

          stub.scriptCommand("command-1", [
            {
              status: "failed",
              machine: { phase: "settled" },
              error: scriptFailed,
            },
          ]);

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.startMachine({ id: "dev" }))
          );

          expect(error._tag).toBe("ScriptFailed");
          expect(error.message).toBe("preparation exited 1");
          expect(error).toMatchObject({
            action: "startMachine",
            id: "dev",
            script: "preparation",
          });
        })
    );

    it.effect(
      "a machine whose host can't be read tells nothing of the request, so the wait reads on",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.scriptCommand("command-1", [
            pending("waiting"),
            pending("waiting"),
            "succeeded",
          ]);

          const made = yield* ticking(
            withClient(stub, (client) => client.createMachine(spec))
          );

          expect(made.machine.phase).toBe("settled");
        })
    );

    it.effect(
      "a host that stays unread ends the wait as a long outage does, saying the request is saved, and isn't retryable",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.scriptCommand("command-1", ["down", pending("waiting")]);

          const { answer: error, elapsed } = yield* clocked(
            withClient(stub, (client) =>
              Effect.flip(client.createMachine(spec))
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error).toMatchObject({ readOnly: false, made: "m-1" });
          expect(error.message).toContain("can't be reached");
          expect(error.message).toContain("the request is saved");
          expect(retryable(error)).toBe(false);
          expect(
            Duration.isGreaterThanOrEqualTo(elapsed, Duration.minutes(2))
          ).toBe(true);
          expect(Duration.isLessThan(elapsed, Duration.minutes(3))).toBe(true);
        })
    );
  });
  describe("a delete", () => {
    it.effect("a delete waits for the row to go", () =>
      Effect.gen(function* () {
        const stub = server({ machines: [machine("dev")] });

        stub.scriptCommand("command-1", [
          pending("deleting"),
          pending("deleting"),
          "succeeded",
        ]);

        const deleted = yield* ticking(
          withClient(stub, (client) => client.deleteMachine({ id: "dev" }))
        );

        expect(deleted).toMatchObject({ status: "succeeded" });
        expect(stub.held()).toStrictEqual([]);
        expect(stub.calls).toStrictEqual([
          "machine.delete",
          "machine.operation",
          "machine.operation",
          "machine.operation",
        ]);
      })
    );

    it.effect(
      "a delete of a resource that is already gone is absent, and done",
      () =>
        Effect.gen(function* () {
          const stub = server({
            machines: [
              machine("dev"),
              machine("undone", {
                state: "missing",
                phase: "failed",
                error: new Internal({ message: "create failed" }),
              }),
            ],
          });

          const deleted = yield* withClient(stub, (client) =>
            Effect.all([
              client.deleteMachine({ id: "dev" }),
              client.deleteMachine({ id: "dev" }),
              client.deleteMachine({ id: "undone" }),
            ])
          );

          expect(deleted).toMatchObject([
            { status: "succeeded" },
            "absent",
            {
              status: "succeeded",
              machine: {
                state: "missing",
                desired: "deleted",
                phase: "settled",
              },
            },
          ]);
          expect(deleted[2]).not.toHaveProperty("machine.error");
        })
    );

    it.effect(
      "a missing operation read after acceptance cannot answer absent or report a failed delete",
      () =>
        Effect.gen(function* () {
          const stub = server({
            machines: [machine("dev")],
            refuse: {
              getOperation: new NotFound({ message: "operation not found" }),
            },
          });

          const error = yield* withClient(stub, (client) =>
            Effect.flip(
              client.deleteMachine({ id: "dev", requestId: "remove" })
            )
          );

          expect(error).toMatchObject({
            _tag: "Unavailable",
            action: "deleteMachine",
            requestId: "remove",
            operationId: "command-1",
            readOnly: false,
            id: "dev",
          });
          expect(error.message).toContain("follow operation command-1");
        })
    );

    it.effect("a failed delete answers the operation’s error", () =>
      Effect.gen(function* () {
        const stub = server({ machines: [machine("dev")] });

        stub.scriptCommand("command-1", [
          {
            status: "failed",
            machine: { phase: "failed" },
            error: new Internal({ message: "the VM wouldn't go" }),
          },
        ]);

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.deleteMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Internal");
        expect(error.message).toBe("the VM wouldn't go");
        expect(error).toMatchObject({ action: "deleteMachine", id: "dev" });
      })
    );

    it.effect(
      "a delete whose host stays unread ends saying it is saved, and isn't retryable",
      () =>
        Effect.gen(function* () {
          const stub = server({ machines: [machine("dev")] });

          stub.scriptCommand("command-1", [pending("waiting")]);

          const error = yield* ticking(
            withClient(stub, (client) =>
              Effect.flip(client.deleteMachine({ id: "dev" }))
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain("the request is saved");
          expect(retryable(error)).toBe(false);
        })
    );
  });

  describe("the wait on a snapshot operation", () => {
    it.effect("publication ends the wait before cleanup", () =>
      Effect.gen(function* () {
        const stub = server();
        stub.scriptBuild("op-1", [
          "building",
          { status: "published", cleanupPending: true },
        ]);

        const built = yield* ticking(
          withClient(stub, (client) => client.createSnapshot(webBuild))
        );

        expect(built).toMatchObject({
          id: "op-1",
          status: "published",
          cleanupPending: true,
        });
      })
    );

    it.effect(
      "a failed replacement answers the operation's error even with a current snapshot",
      () =>
        Effect.gen(function* () {
          const stub = server();
          stub.scriptBuild("op-1", [{ status: "failed", error: scriptFailed }]);

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.createSnapshot(webBuild))
          );

          expect(error).toMatchObject({
            _tag: "ScriptFailed",
            action: "createSnapshot",
            id: "op-1",
          });
        })
    );

    it.effect(
      "follow resumes the recorded operation even after the snapshot name disappears",
      () =>
        Effect.gen(function* () {
          const stub = server();
          stub.scriptBuild("op-1", [
            "building",
            { status: "failed", error: scriptFailed },
          ]);

          const error = yield* ticking(
            withClient(
              stub,
              (client) =>
                Effect.gen(function* () {
                  const { id } = yield* client.createSnapshot(webBuild);
                  yield* client.deleteSnapshot({ id: "web" });

                  return yield* Effect.flip(client.followOperation({ id }));
                }),
              { noWait: true }
            )
          );

          expect(error).toMatchObject({
            _tag: "ScriptFailed",
            action: "getOperation",
            id: "op-1",
          });
        })
    );
  });

  describe("an outage during a wait", () => {
    it.effect(
      "a wait reads on through the reads a stop of the control plane cuts",
      () =>
        Effect.gen(function* () {
          const stub = server({ machines: [stoppedDev] });

          stub.scriptCommand("command-1", ["cut", "down", "succeeded"]);

          const started = yield* ticking(
            withClient(stub, (client) => client.startMachine({ id: "dev" }))
          );

          expect(started.machine).toMatchObject({
            state: "running",
            phase: "settled",
          });
        })
    );

    it.effect(
      "a long outage ends Unavailable, saying the request is saved, and isn't retryable",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.scriptCommand("command-1", ["down"]);

          const { answer: error, elapsed } = yield* clocked(
            withClient(stub, (client) =>
              Effect.flip(client.createMachine(spec))
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain("the request is saved");
          expect(error).toMatchObject({
            readOnly: false,
            action: "createMachine",
            id: "m-1",
            made: "m-1",
          });
          expect(retryable(error)).toBe(false);
          expect(
            Duration.isGreaterThanOrEqualTo(elapsed, Duration.minutes(2))
          ).toBe(true);
          expect(Duration.isLessThan(elapsed, Duration.minutes(3))).toBe(true);
        })
    );

    it.effect("a read between outages starts the outage over", () =>
      Effect.gen(function* () {
        const slowRead = Duration.seconds(10);
        const stub = server({ answerAfter: { getOperation: slowRead } });

        const downs = Array.from(
          {
            length:
              Duration.toMillis(Client.outageLimit) /
              Duration.toMillis(slowRead) /
              2,
          },
          () => "down" as const
        );

        stub.scriptCommand("command-1", [
          ...downs,
          pending("creating"),
          ...downs,
          "succeeded",
        ]);

        const made = yield* ticking(
          withClient(stub, (client) => client.createMachine(spec)),
          Duration.seconds(1)
        );

        expect(made.machine.phase).toBe("settled");
      })
    );

    it.effect(
      "an outage is measured in time: a server gone silent ends the wait as one gone down does",
      () =>
        Effect.gen(function* () {
          const stub = server({ machines: [machine("dev")] });
          const { origin } = new URL(url);
          const network = new Map<string, Endpoint>([[origin, stub]]);

          stub.scriptCommand("command-1", [pending("starting")]);

          const { answer: error, elapsed } = yield* clocked(
            Effect.gen(function* () {
              const client = yield* Client.make({ url, token: callerToken });

              const waited = yield* Effect.forkChild(
                Effect.flip(client.startMachine({ id: "dev" }))
              );

              while (!stub.calls.includes("machine.operation")) {
                yield* TestClock.withLive(Effect.sleep(Duration.millis(1)));
              }

              network.set(origin, new Silent());

              return yield* Fiber.join(waited);
            }).pipe(Effect.provide(transport(network)))
          );

          expect(error._tag).toBe("Unavailable");
          expect(retryable(error)).toBe(false);
          expect(Duration.isLessThan(elapsed, Duration.minutes(4))).toBe(true);
        })
    );
  });

  describe("options", () => {
    it.effect(
      "a wait that outlasts `timeout` is Unavailable: the request goes on",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.scriptCommand("command-1", [pending("creating")]);

          const { answer: error, elapsed } = yield* clocked(
            withClient(
              stub,
              (client) => Effect.flip(client.createMachine(spec)),
              { timeout: Duration.minutes(5) }
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain("didn't rest within 5m");
          expect(error.message).toContain("the request is saved");
          expect(error).toMatchObject({
            readOnly: false,
            action: "createMachine",
            made: "m-1",
          });
          expect(retryable(error)).toBe(false);
          expect(Duration.isLessThan(elapsed, Duration.minutes(6))).toBe(true);
        })
    );

    it.effect(
      "`noWait` answers the recorded row of every mutation, reading nothing",
      () =>
        Effect.gen(function* () {
          const stub = server({
            machines: [
              stoppedDev,
              machine("stop"),
              machine("resize"),
              machine("delete"),
            ],
          });

          const answers = yield* withClient(
            stub,
            (client) =>
              Effect.all({
                created: client.createMachine(spec),
                started: client.startMachine({ id: "dev" }),
                stopped: client.stopMachine({ id: "stop" }),
                resized: client.resizeMachine({ id: "resize", ...sizes }),
                built: client.createSnapshot(webBuild),
                deleted: client.deleteMachine({ id: "delete" }),
              }),
            { noWait: true }
          );

          expect(answers).toMatchObject({
            created: { status: "pending", machine: { id: "m-1" } },
            started: { command: "start", status: "pending" },
            stopped: { command: "stop", status: "pending" },
            resized: { command: "resize", status: "pending" },
            deleted: { command: "delete", status: "pending" },
            built: { status: "building" },
          });
          expect(stub.holds).toStrictEqual([]);
        })
    );
  });
});
