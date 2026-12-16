import { it } from "@effect/vitest";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
} from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  Capacity,
  Client,
  Conflict,
  Http,
  Internal,
  NotFound,
  NotOffered,
  readTimeout,
  replyTimeout,
  retryable,
  ScriptFailed,
  Unavailable,
  Unconfirmed,
  version,
  RuntimeName,
} from "../src/index.ts";
import type {
  ExecRequest,
  MachineSpec,
  Build,
  Template,
} from "../src/index.ts";
import { elapsing, ticking } from "./clock.ts";
import {
  build,
  machine,
  Silent,
  stubServer,
  transport,
} from "./stub-server.ts";
import type { Endpoint, StubServer, StubServerOptions } from "./stub-server.ts";
import { callerToken } from "./tls.ts";

const stubs: StubServer[] = [];

const recorded = machine("dev", { phase: "observing" });
const building = build("web@1", { phase: "building" });

const template = (...builds: Build[]): Template => ({
  id: "web",
  createdAt: building.createdAt,
  state: "ready",
  current: "web@1",
  builds,
});

const ready = template(build("web@1"));

const server = (options?: StubServerOptions) => {
  const stub = stubServer({
    ...options,
    replies: {
      createMachine: Effect.succeed(recorded),
      startMachine: Effect.succeed(recorded),
      stopMachine: Effect.succeed({ ...recorded, desired: "stopped" }),
      resizeMachine: Effect.succeed({ ...recorded, cpu: 4 }),
      deleteMachine: Effect.succeed({ ...recorded, desired: "deleted" }),
      buildTemplate: Effect.succeed(building),
      getTemplate: Effect.succeed(ready),
      ...options?.replies,
    },
  });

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

const clocked = <A, E>(wait: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const answer = yield* ticking(wait);
    const ended = yield* Clock.currentTimeMillis;

    return { answer, elapsed: Duration.millis(ended - started) };
  });

const spec: MachineSpec = {
  base: "ubuntu",
  runtime: RuntimeName.make("smolvm"),
  size: "small",
};

const webBuild = {
  template: "web",
  setup: { script: "#!/bin/sh\n" },
  ...spec,
};

const scriptFailed = new ScriptFailed({
  message: "setup exited 1",
  script: "setup",
});

describe("client", () => {
  afterEach(async () => {
    await Promise.all(
      stubs.splice(0).map(async (stub) => {
        await stub.dispose();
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

    it.effect("every call kind sends the SDK's version", () =>
      Effect.gen(function* () {
        const stub = server({
          replies: {
            listHosts: Effect.succeed([]),
            listMachines: Effect.succeed([]),
            getCapacity: Effect.succeed({ usage: [], unreported: [] }),
            listTemplates: Effect.succeed([ready]),
            deleteTemplate: Effect.succeed(null),
            execMachine: Effect.succeed({
              exitCode: 0,
              output: "",
              truncated: false,
            }),
          },
        });

        stub.script("dev", ["settled"]);

        yield* withClient(
          stub,
          (client) =>
            Effect.gen(function* () {
              yield* client.listHosts();
              yield* client.listMachines();
              yield* client.getCapacity();
              yield* client.createMachine({ ...spec, id: "dev" });
              yield* client.getMachine({ id: "dev" });
              yield* client.startMachine({ id: "dev" });
              yield* client.stopMachine({ id: "dev" });
              yield* client.resizeMachine({ id: "dev", size: "medium" });
              yield* client.buildTemplate(webBuild);
              yield* client.listTemplates();
              yield* client.getTemplate({ id: "web" });
              yield* client.execMachine({ id: "dev", argv: ["true"] });
              yield* client.deleteTemplate({ id: "web" });
              yield* client.deleteMachine({ id: "dev" });
            }),
          { noWait: true }
        );

        expect(new Set(stub.calls)).toStrictEqual(
          new Set(Http.actions.map(({ name }) => name))
        );
        expect(stub.versions).toStrictEqual(stub.calls.map(() => version));
      })
    );

    it.effect(
      "a create from a template sends the template and the sizes given, and no base",
      () =>
        Effect.gen(function* () {
          const stub = server({
            replies: { createMachine: Effect.succeed(machine("box")) },
          });

          stub.script("box", ["settled"]);
          yield* withClient(stub, (client) =>
            client.createMachine({ id: "box", template: "web", size: "medium" })
          );

          expect(stub.creates).toStrictEqual([
            { id: "box", template: "web", size: "medium" },
          ]);
        })
    );

    it.effect(
      "exec sends the command whole and answers what ran, within its timeout and the reply's",
      () =>
        Effect.gen(function* () {
          const stub = server({
            replies: {
              execMachine: Effect.succeed({
                exitCode: 3,
                output: "out",
                truncated: false,
              }),
            },
          });

          const answered = yield* withClient(stub, (client) =>
            client.execMachine({
              id: "dev",
              argv: ["/bin/sh", "-c", "cat"],
              user: "user",
              env: { TOKEN: "t" },
              stdin: "in",
              timeoutSeconds: 30,
            })
          );

          expect(answered).toStrictEqual({
            exitCode: 3,
            output: "out",
            truncated: false,
          });
          expect(stub.execs).toStrictEqual([
            {
              id: "dev",
              argv: ["/bin/sh", "-c", "cat"],
              user: "user",
              env: { TOKEN: "t" },
              stdin: "in",
              timeoutSeconds: 30,
            },
          ]);
        })
    );

    it.effect(
      "an exec with no timeout waits past the reply timeout, and one with a timeout gives up after it, the 15 s its host takes to end it, the control plane's wait for a step, and the reply's",
      () =>
        Effect.gen(function* () {
          const silent = new Silent();

          const [early, error] = yield* withClient(silent, (client) =>
            Effect.gen(function* () {
              const unbounded = yield* Effect.forkChild(
                client.execMachine({ id: "dev", argv: ["sleep"] })
              );

              const bounded = yield* Effect.forkChild(
                Effect.flip(
                  client.execMachine({
                    id: "dev",
                    argv: ["sleep"],
                    timeoutSeconds: 10,
                  })
                )
              );

              yield* Effect.yieldNow;
              yield* TestClock.adjust(
                Duration.sum(
                  Duration.sum(replyTimeout, readTimeout),
                  Duration.seconds(10 + 15 - 1)
                )
              );

              const polled = [unbounded.pollUnsafe(), bounded.pollUnsafe()];

              yield* TestClock.adjust(Duration.seconds(1));

              return [polled, yield* Fiber.join(bounded)] as const;
            })
          );

          expect(early).toStrictEqual([undefined, undefined]);
          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain("may have run");
        })
    );
  });

  describe("errors", () => {
    it.effect(
      "the server's error comes back naming the action and the ID",
      () =>
        Effect.gen(function* () {
          const stub = server();
          stub.script("gone", ["gone"]);

          const error = yield* withClient(stub, (client) =>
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
            server({
              replies: {
                createMachine: Effect.fail(
                  new NotOffered({ message: "not offered", base: "ubuntu" })
                ),
              },
            }),
            (client) =>
              Effect.flip(client.createMachine({ ...spec, id: "dev" }))
          );

          expect(error._tag).toBe("NotOffered");
          expect(error).toMatchObject({
            action: "createMachine",
            id: "dev",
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
      "a create that doesn't encode says once what is wrong with what it names, a template or a base",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const refused = yield* withClient(stub, (client) =>
            Effect.all([
              Effect.flip(
                client.createMachine({ id: "2dev", template: "web" })
              ),
              Effect.flip(client.createMachine({ ...spec, id: "2dev" })),
            ])
          );

          expect(refused.map(({ message }) => message)).toStrictEqual([
            `createMachine 2dev: the request doesn't match the action's input: a name is 1 to 62 characters: it starts with a letter, then letters, digits and '-', with no '--' and no '-' at the end\n  at ["id"]`,
            `createMachine 2dev: the request doesn't match the action's input: a name is 1 to 62 characters: it starts with a letter, then letters, digits and '-', with no '--' and no '-' at the end\n  at ["id"]`,
          ]);
          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "an environment name that isn't a variable's name, or a label key that isn't a name, is Invalid naming it, and sends nothing",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const errors = yield* withClient(stub, (client) =>
            Effect.all([
              Effect.flip(
                client.execMachine({
                  id: "dev",
                  argv: ["true"],
                  env: { OK: "1", "1BAD": "x" },
                })
              ),
              Effect.flip(
                client.execMachine({
                  id: "dev",
                  argv: ["true"],
                  env: { "A-B": "x" },
                })
              ),
              Effect.flip(
                client.createMachine({
                  ...spec,
                  id: "new",
                  labels: { "Bad Key": "x" },
                })
              ),
            ])
          );

          expect(errors.map(({ _tag }) => _tag)).toStrictEqual([
            "Invalid",
            "Invalid",
            "Invalid",
          ]);
          expect(errors.map(({ message }) => message)).toStrictEqual([
            expect.stringContaining('"1BAD"'),
            expect.stringContaining('"A-B"'),
            expect.stringContaining('"Bad Key"'),
          ]);
          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "a command whose argument, user or environment value holds a NUL byte is Invalid, and sends nothing",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const errors = yield* withClient(stub, (client) =>
            Effect.forEach(
              new Array<ExecRequest>(
                { id: "dev", argv: ["echo", "a\0b"] },
                { id: "dev", argv: ["\0"] },
                { id: "dev", argv: ["true"], user: "ad\0min" },
                { id: "dev", argv: ["true"], env: { TOKEN: "sekret-value\0" } }
              ),
              (request) => Effect.flip(client.execMachine(request))
            )
          );

          for (const error of errors) {
            expect(error._tag).toBe("Invalid");
            expect(error.message).toContain("NUL");
            expect(error.message).not.toContain("sekret-value");
            expect(error).toMatchObject({ action: "execMachine" });
          }

          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "the built-in Unavailable on the wire is the SDK's Unavailable, readOnly: a refusal that made nothing, so it can be retried",
      () =>
        Effect.gen(function* () {
          const stub = server({
            replies: {
              createMachine: Effect.fail(
                new Action.Unavailable({
                  message: "no host answered",
                })
              ),
            },
          });

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.createMachine({ ...spec, id: "dev" }))
          );

          expect(error).toStrictEqual(
            new Unavailable({
              message: "no host answered",
              readOnly: true,
              action: "createMachine",
              id: "dev",
            })
          );
          expect(retryable(error)).toBe(true);
          expect(stub.calls).toStrictEqual(["createMachine"]);
        })
    );

    it.effect(
      "Unconfirmed on the wire is the SDK's Unavailable, not readOnly: the command may have run, so it isn't retried",
      () =>
        Effect.gen(function* () {
          const stub = server({
            replies: {
              execMachine: Effect.fail(
                new Unconfirmed({ message: "host h didn't answer" })
              ),
            },
          });

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.execMachine({ id: "dev", argv: ["true"] }))
          );

          expect(error).toStrictEqual(
            new Unavailable({
              message: "host h didn't answer",
              readOnly: false,
              action: "execMachine",
              id: "dev",
            })
          );
          expect(retryable(error)).toBe(false);
        })
    );

    it.effect(
      "a name that is taken is Conflict about the name, and names nothing made",
      () =>
        Effect.gen(function* () {
          const stub = server({
            replies: {
              createMachine: Effect.fail(
                new Conflict({ message: "dev exists", id: "dev" })
              ),
            },
          });

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.createMachine({ ...spec, id: "dev" }))
          );

          expect(error._tag).toBe("Conflict");
          expect(error).toMatchObject({ id: "dev" });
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

  describe("no reply", () => {
    it.effect(
      "a mutation whose reply is lost is Unavailable, names the ID, and is not retried",
      () =>
        Effect.gen(function* () {
          const stub = server();

          const error = yield* withClient({ lost: stub }, (client) =>
            Effect.flip(client.createMachine({ ...spec, id: "dev" }))
          );

          expect(error._tag).toBe("Unavailable");
          expect(retryable(error)).toBe(false);
          expect(error.message).toContain("read dev");
          expect(error.message).toContain("may have run");
          expect(error).toMatchObject({ readOnly: false, made: "dev" });
          expect(stub.calls).toStrictEqual(["createMachine"]);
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

          stub.script("dev", ["cut"]);

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.getMachine({ id: "dev" }))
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
              Effect.flip(client.createMachine({ ...spec, id: "dev" }))
            );

            expect(read._tag, `${gateway}`).toBe("Unavailable");
            expect(retryable(read), `${gateway}`).toBe(true);
            expect(made, `${gateway}`).toMatchObject({
              _tag: "Unavailable",
              readOnly: false,
              made: "dev",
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
      "a mutation that outlasts the reply timeout is a lost reply, naming the ID to read",
      () =>
        Effect.gen(function* () {
          const silent = new Silent();

          const error = yield* elapsing(
            "50 millis",
            withClient(
              silent,
              (client) =>
                Effect.flip(client.createMachine({ ...spec, id: "dev" })),
              { replyTimeout: Duration.millis(50) }
            ),
            silent.reached
          );

          expect(error._tag).toBe("Unavailable");
          expect(retryable(error)).toBe(false);
          expect(error.message).toContain("timed out after 50ms");
          expect(error.message).toContain("may have run: read dev to see");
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
            answerAfter: {
              createMachine: Duration.seconds(10),
              getMachine: Duration.seconds(5),
            },
          });

          stub.script("dev", ["starting"]);

          const { answer, elapsed } = yield* clocked(
            withClient(
              stub,
              (client) =>
                Effect.flip(client.createMachine({ ...spec, id: "dev" })),
              { timeout: Duration.seconds(20) }
            )
          );

          expect(Duration.toSeconds(elapsed)).toBe(20);
          expect(answer).toMatchObject({
            _tag: "Unavailable",
            readOnly: false,
            made: "dev",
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
                  Effect.flip(client.createMachine({ ...spec, id: "dev" }))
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
            made: "dev",
          });
          expect(error.message).toContain(
            "(its timeout of 5s ran out); the action may have run"
          );
        })
    );
  });

  describe("the wait on a machine", () => {
    it.effect(
      "a mutation answers with the first rest it reads, sleeping for nothing",
      () =>
        Effect.gen(function* () {
          const stub = server();
          stub.script("dev", ["settled"]);

          const made = yield* withClient(stub, (client) =>
            client.createMachine({ ...spec, id: "dev" })
          );

          expect(made).toMatchObject({
            id: "dev",
            state: "running",
            desired: "running",
            phase: "settled",
          });
          expect(stub.holds).toHaveLength(1);
        })
    );

    it.effect("each phase on the way is read past, up to the rest", () =>
      Effect.gen(function* () {
        for (const phase of [
          "observing",
          "creating",
          "starting",
          "stopping",
          "resizing",
          "deleting",
        ] as const) {
          const stub = server();

          stub.script("dev", [phase, "settled"]);

          const answer = yield* ticking(
            withClient(stub, (client) => client.startMachine({ id: "dev" }))
          );

          expect(answer.state, phase).toBe("running");
          expect(answer.phase, phase).toBe("settled");
        }
      })
    );

    it.effect(
      "a wait on a machine or a build holds each of its reads on the server, and reads again as soon as one answers, sleeping for nothing",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", ["starting", "settled"]);

          const answers = yield* withClient(stub, (client) =>
            Effect.all([
              client.startMachine({ id: "dev" }),
              client.buildTemplate(webBuild),
            ])
          );

          expect([answers.map(({ id }) => id), stub.holds]).toStrictEqual([
            ["dev", "web@1"],
            [5, 5, 5],
          ]);
        })
    );

    it.effect(
      "a resize rests at the sizes, under what the machine was asked to be",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [
            "resizing",
            { phase: "settled", desired: "stopped", state: "stopped", cpu: 4 },
          ]);

          const resized = yield* ticking(
            withClient(stub, (client) =>
              client.resizeMachine({ id: "dev", size: "medium" })
            )
          );

          expect(resized).toMatchObject({ cpu: 4, state: "stopped" });
        })
    );

    it.effect(
      "a resize rests at its sizes under a wish asked after it, as any wish but a delete leaves it to run",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [
            { desired: "stopped", phase: "resizing" },
            { cpu: 4, desired: "stopped", state: "stopped", phase: "settled" },
          ]);

          const resized = yield* ticking(
            withClient(stub, (client) =>
              client.resizeMachine({ id: "dev", size: "medium" })
            )
          );

          expect(resized).toMatchObject({ cpu: 4, desired: "stopped" });
        })
    );

    it.effect("a resize a delete lands on is Superseded by it", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", [
          {
            desired: "deleted",
            phase: "failed",
            error: new Internal({ message: "the VM wouldn't go" }),
          },
        ]);

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.resizeMachine({ id: "dev", size: "medium" }))
        );

        expect(error).toMatchObject({ _tag: "Superseded", by: "deleted" });
      })
    );

    it.effect(
      "a rest at failed answers the row's error, naming the action",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [{ phase: "failed", error: scriptFailed }]);

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.startMachine({ id: "dev" }))
          );

          expect(error._tag).toBe("ScriptFailed");
          expect(error.message).toBe("setup exited 1");
          expect(error).toMatchObject({
            action: "startMachine",
            id: "dev",
            script: "setup",
          });
        })
    );

    it.effect("a rest at failed with no error is Internal", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", [{ phase: "failed", desired: "stopped" }]);

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.stopMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Internal");
        expect(error.message).toContain("saying nothing");
      })
    );

    it.effect("a rest at lost is Missing: it can only be deleted", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", ["lost"]);

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.startMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Missing");
        expect(error).toMatchObject({
          machine: "dev",
          action: "startMachine",
        });
        expect(retryable(error)).toBe(false);
      })
    );

    it.effect(
      "a machine whose host can't be read tells nothing of the request, so the wait reads on",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", ["waiting", "waiting", "settled"]);

          const made = yield* ticking(
            withClient(stub, (client) =>
              client.createMachine({ ...spec, id: "dev" })
            )
          );

          expect(made.phase).toBe("settled");
        })
    );

    it.effect(
      "a host that stays unread ends the wait as a long outage does, saying the request is saved, and isn't retryable",
      () =>
        Effect.gen(function* () {
          const stub = server({
            answerAfter: { getMachine: Duration.seconds(5) },
          });

          stub.script("dev", ["down", "waiting"]);

          const { answer: error, elapsed } = yield* clocked(
            withClient(stub, (client) =>
              Effect.flip(client.createMachine({ ...spec, id: "dev" }))
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error).toMatchObject({ readOnly: false, made: "dev" });
          expect(error.message).toContain("can't be reached");
          expect(error.message).toContain("the request is saved");
          expect(retryable(error)).toBe(false);
          expect(
            Duration.isGreaterThanOrEqualTo(elapsed, Duration.minutes(2))
          ).toBe(true);
          expect(Duration.isLessThan(elapsed, Duration.minutes(3))).toBe(true);
        })
    );

    it.effect(
      "a machine deleted and made again under its name during the wait is Superseded by the delete",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [
            {
              createdAt: DateTime.makeUnsafe("2026-10-02T00:00:00Z"),
              state: "running",
              desired: "running",
              phase: "settled",
            },
          ]);

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.startMachine({ id: "dev" }))
          );

          expect(error).toMatchObject({
            _tag: "Superseded",
            by: "deleted",
            action: "startMachine",
            id: "dev",
          });
        })
    );

    it.effect(
      "a later request's rest is Superseded, naming what it asked",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [
            { desired: "stopped", state: "stopped", phase: "settled" },
          ]);

          const error = yield* withClient(stub, (client) =>
            Effect.flip(client.startMachine({ id: "dev" }))
          );

          expect(error._tag).toBe("Superseded");
          expect(error).toMatchObject({
            by: "stopped",
            action: "startMachine",
            id: "dev",
          });
        })
    );

    it.effect("a later request wins over how the row failed", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", [
          { desired: "stopped", phase: "failed", error: scriptFailed },
        ]);

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.startMachine({ id: "dev" }))
        );

        expect(error).toMatchObject({ _tag: "Superseded", by: "stopped" });
      })
    );

    it.effect("a row deleted during the wait is Superseded by the delete", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", ["starting", "gone"]);

        const error = yield* ticking(
          withClient(stub, (client) =>
            Effect.flip(client.startMachine({ id: "dev" }))
          )
        );

        expect(error._tag).toBe("Superseded");
        expect(error).toMatchObject({
          by: "deleted",
          action: "startMachine",
          id: "dev",
        });
      })
    );

    it.effect(
      "a recorded row that already says deleted is Superseded at once, sending no read",
      () =>
        Effect.gen(function* () {
          for (const noWait of [false, true]) {
            const stub = server({
              replies: {
                startMachine: Effect.succeed(
                  machine("dev", { desired: "deleted", phase: "deleting" })
                ),
              },
            });

            const error = yield* withClient(
              stub,
              (client) => Effect.flip(client.startMachine({ id: "dev" })),
              { noWait }
            );

            expect(error).toMatchObject({ _tag: "Superseded", by: "deleted" });
            expect(stub.calls).toStrictEqual(["startMachine"]);
          }
        })
    );
  });

  describe("a delete", () => {
    it.effect("a delete waits for the row to go", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", ["deleting", "deleting", "gone"]);

        const deleted = yield* ticking(
          withClient(stub, (client) => client.deleteMachine({ id: "dev" }))
        );

        expect(deleted).toBe("deleted");
        expect(stub.holds).toHaveLength(3);
      })
    );

    it.effect(
      "a delete of a resource that is already gone is absent, and done",
      () =>
        Effect.gen(function* () {
          const absent = server({
            replies: {
              deleteMachine: Effect.fail(
                new NotFound({ id: "dev", message: "gone" })
              ),
            },
          });

          const undone = server({
            replies: { deleteMachine: Effect.succeed(null) },
          });

          expect(
            yield* withClient(absent, (client) =>
              client.deleteMachine({ id: "dev" })
            )
          ).toBe("absent");
          expect(
            yield* withClient(undone, (client) =>
              client.deleteMachine({ id: "dev" })
            )
          ).toBe("deleted");
        })
    );

    it.effect("a failed delete answers the row's error", () =>
      Effect.gen(function* () {
        const stub = server();

        stub.script("dev", [
          {
            phase: "failed",
            desired: "deleted",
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
      "a delete reads on through a host it can't read, and through a step it cut short, whose failure isn't the delete's",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [
            {
              desired: "deleted",
              phase: "deleting",
              error: new Internal({ message: "the disk didn't grow" }),
            },
            "waiting",
            "gone",
          ]);

          const deleted = yield* ticking(
            withClient(stub, (client) => client.deleteMachine({ id: "dev" }))
          );

          expect(deleted).toBe("deleted");
        })
    );

    it.effect(
      "a delete whose host stays unread ends saying it is saved, and isn't retryable",
      () =>
        Effect.gen(function* () {
          const stub = server({
            answerAfter: { getMachine: Duration.seconds(5) },
          });

          stub.script("dev", [{ desired: "deleted", phase: "waiting" }]);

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

    it.effect(
      "a create of the name during the wait ends it, even one whose host can't be read: the delete is done",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", [
            {
              createdAt: DateTime.makeUnsafe("2026-10-02T00:00:00Z"),
              desired: "running",
              phase: "waiting",
            },
          ]);

          const deleted = yield* withClient(stub, (client) =>
            client.deleteMachine({ id: "dev" })
          );

          expect(deleted).toBe("deleted");
        })
    );
  });

  describe("the wait on a template build", () => {
    it.effect("a template build waits for the build to end", () =>
      Effect.gen(function* () {
        const replies: Template[] = [
          {
            id: "web",
            createdAt: building.createdAt,
            state: "building",
            builds: [building],
          },
        ];

        const stub = server({
          replies: { getTemplate: Effect.sync(() => replies.shift() ?? ready) },
        });

        const built = yield* ticking(
          withClient(stub, (client) => client.buildTemplate(webBuild))
        );

        expect(built).toMatchObject({ id: "web@1", phase: "ready" });
        expect(stub.holds).toHaveLength(2);
      })
    );

    it.effect("a template build that fails answers the build's error", () =>
      Effect.gen(function* () {
        const stub = server({
          replies: {
            buildTemplate: Effect.succeed(
              build("web@2", { phase: "building" })
            ),
            getTemplate: Effect.succeed(
              template(
                build("web@1"),
                build("web@2", { phase: "failed", error: scriptFailed })
              )
            ),
          },
        });

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.buildTemplate(webBuild))
        );

        expect(error._tag).toBe("ScriptFailed");
        expect(error).toMatchObject({ action: "buildTemplate", id: "web@2" });
      })
    );

    it.effect("a template deleted during its build's wait is NotFound", () =>
      Effect.gen(function* () {
        const stub = server({
          replies: {
            getTemplate: Effect.fail(
              new NotFound({ id: "web", message: "gone" })
            ),
          },
        });

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.buildTemplate({ ...webBuild }))
        );

        expect(error._tag).toBe("NotFound");
      })
    );
  });

  describe("an outage during a wait", () => {
    it.effect(
      "a wait reads on through the reads a stop of the control plane cuts",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", ["cut", "down", "settled"]);

          const started = yield* ticking(
            withClient(stub, (client) => client.startMachine({ id: "dev" }))
          );

          expect(started).toMatchObject({ state: "running", phase: "settled" });
        })
    );

    it.effect(
      "a long outage ends Unavailable, saying the request is saved, and isn't retryable",
      () =>
        Effect.gen(function* () {
          const stub = server();

          stub.script("dev", ["down"]);

          const { answer: error, elapsed } = yield* clocked(
            withClient(stub, (client) =>
              Effect.flip(client.createMachine({ ...spec, id: "dev" }))
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain("the request is saved");
          expect(error).toMatchObject({
            readOnly: false,
            action: "createMachine",
            id: "dev",
            made: "dev",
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
        const stub = server({ answerAfter: { getMachine: slowRead } });

        const downs = Array.from(
          {
            length:
              Duration.toMillis(Client.outageLimit) /
              Duration.toMillis(slowRead) /
              2,
          },
          () => "down" as const
        );

        stub.script("dev", [...downs, "creating", ...downs, "settled"]);

        const made = yield* ticking(
          withClient(stub, (client) =>
            client.createMachine({ ...spec, id: "dev" })
          ),
          Duration.seconds(1)
        );

        expect(made.phase).toBe("settled");
      })
    );

    it.effect(
      "an outage is measured in time: a server gone silent ends the wait as one gone down does",
      () =>
        Effect.gen(function* () {
          const { origin } = new URL(url);
          const network = new Map<string, Endpoint>();

          const stub = server({
            replies: {
              startMachine: Effect.sync(() => {
                network.set(origin, new Silent());

                return recorded;
              }),
            },
          });

          network.set(origin, stub);

          const { answer: error, elapsed } = yield* clocked(
            Effect.gen(function* () {
              const client = yield* Client.make({ url, token: callerToken });

              return yield* Effect.flip(client.startMachine({ id: "dev" }));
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
          const stub = server({
            answerAfter: { getMachine: Duration.seconds(5) },
          });

          stub.script("dev", ["creating"]);

          const { answer: error, elapsed } = yield* clocked(
            withClient(
              stub,
              (client) =>
                Effect.flip(client.createMachine({ ...spec, id: "dev" })),
              { timeout: Duration.minutes(5) }
            )
          );

          expect(error._tag).toBe("Unavailable");
          expect(error.message).toContain("didn't rest within 5m");
          expect(error.message).toContain("the request is saved");
          expect(error).toMatchObject({
            readOnly: false,
            action: "createMachine",
            made: "dev",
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
            replies: {
              createMachine: Effect.succeed(
                machine("new", { phase: "observing" })
              ),
            },
          });

          const answers = yield* withClient(
            stub,
            (client) =>
              Effect.all({
                created: client.createMachine({ ...spec, id: "new" }),
                started: client.startMachine({ id: "dev" }),
                stopped: client.stopMachine({ id: "dev" }),
                resized: client.resizeMachine({ id: "dev", size: "medium" }),
                built: client.buildTemplate(webBuild),
                deleted: client.deleteMachine({ id: "dev" }),
              }),
            { noWait: true }
          );

          expect(answers).toMatchObject({
            created: { phase: "observing" },
            started: { phase: "observing", desired: "running" },
            stopped: { phase: "observing", desired: "stopped" },
            resized: { phase: "observing", cpu: 4 },
            built: { phase: "building" },
            deleted: "deleted",
          });
          expect(stub.holds).toStrictEqual([]);
        })
    );
  });

  describe("made", () => {
    it.effect("a failure of a create names what it makes", () =>
      Effect.gen(function* () {
        const stub = server({
          replies: { createMachine: Effect.succeed(machine("new")) },
        });

        stub.script("new", [
          { phase: "failed", error: new Capacity({ message: "no room" }) },
        ]);

        const error = yield* withClient(stub, (client) =>
          Effect.flip(client.createMachine({ ...spec, id: "new" }))
        );

        expect(error).toMatchObject({
          _tag: "Capacity",
          action: "createMachine",
          id: "new",
          made: "new",
        });
        expect(retryable(error)).toBe(true);
      })
    );
  });
});
