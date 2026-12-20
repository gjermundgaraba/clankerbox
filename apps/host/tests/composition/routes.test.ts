import { createHash } from "node:crypto";

import {
  HostHttp,
  HostInfo,
  memberPath,
  Report,
} from "@clankerbox/host-contract";
import type { HostAction, hostActionsByName } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  Internal,
  Invalid,
  version,
  versionHeader,
} from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Logger,
  Option,
  References,
  Schedule,
  Schema,
} from "effect";
import { HttpServerRequest } from "effect/http";
import { expect } from "vite-plus/test";

import { image as boatImage } from "../fake-boat.ts";
import { startBoatHost } from "../rented.ts";
import { initialSizes } from "../sizes.ts";
import { image, presets } from "../support.ts";
import { send, serve } from "./member.ts";

const versioned = (sent: string) => ({ [versionHeader]: sent });

const bump = (part: 1 | 2) =>
  version
    .split(".")
    .map((value, index) => (index === part ? String(Number(value) + 1) : value))
    .join(".");

const routes = [...HostHttp.actions, { name: "session" }] as const;

type Member = Pick<Effect.Success<ReturnType<typeof serve>>, "server" | "id">;

const post = (
  host: Member,
  name: string,
  body: unknown,
  headers: Record<string, string> = versioned(version),
  prefix = memberPath(host.id)
) =>
  name === "session"
    ? send(host.server, "POST", `${prefix}/session`, body, {
        connection: "Upgrade",
        upgrade: "clankerbox-session",
        ...headers,
      })
    : send(host.server, "POST", `${prefix}/host/${name}`, body, headers);

const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Report));

const decodeInvalid = Schema.decodeUnknownSync(Schema.fromJsonString(Invalid));

const decodeHost = Schema.decodeUnknownSync(Schema.fromJsonString(HostInfo));

const bootOf = (host: Member) =>
  Effect.map(post(host, "readHost", {}), ({ body }) => decodeHost(body).boot);

const deliver = (
  host: Member,
  operation: Omit<Body<"runOperation">, "boot">,
  headers?: Record<string, string>
) =>
  Effect.flatMap(bootOf(host), (boot) =>
    post(host, "runOperation", { ...operation, boot }, headers)
  );

const target = { name: "dev", instance: "0123456789abcdef0123456789abcdef" };

const dev = { ...target, ...initialSizes };

const made = (
  id: string,
  sequence = 1,
  sourceImage = image
): Omit<Body<"runOperation">, "boot"> => ({
  id,
  sequence,
  step: {
    _tag: "make",
    machine: dev,
    builder: {},
    source: {
      _tag: "base",
      base: "ubuntu",
      binding: createHash("sha256").update(sourceImage).digest("hex"),
    },
    machines: [],
  },
});

type Body<N extends HostAction> =
  (typeof hostActionsByName)[N]["input"]["Encoded"];

const bodiesFor = (boot: string) => {
  const actions = {
    readHost: {},
    checkClone: { machine: dev, copy: dev, machines: [] },
    readMachines: {
      machines: [target],
    },
    readSizes: { target },
    readCapacity: { machines: [dev] },
    runOperation: { ...made("op-1"), boot },
    waitOperation: { id: "op-1" },
    cancelOperation: { id: "op-1" },
    collectOperation: { id: "op-1" },
  } satisfies { readonly [N in HostAction]: Body<N> };

  return { ...actions, session: { machine: dev } };
};

const finished = (host: Member, id: string) =>
  Effect.map(post(host, "waitOperation", { id }), ({ body }) =>
    decodeReport(body)
  );

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a host tells the control plane what it needs of it, the image each base names included",
    () =>
      Effect.gen(function* () {
        const host = yield* serve();
        const { operations } = host;
        const answer = yield* post(host, "readHost", {});

        expect(decodeHost(answer.body)).toStrictEqual({
          id: "smolvm",
          traits: presets.smolvm.traits,
          version,
          runtimeVersion: "fake",
          baseSources: operations.baseSources,
          boot: operations.boot,
        });
      })
  );

  it.effect(
    "an operation runs over the routes, is reported, and is forgotten once collected",
    () =>
      Effect.gen(function* () {
        const host = yield* serve();
        const { fake, operations } = host;
        const sent = yield* deliver(host, made("op-1"));
        const done = yield* finished(host, "op-1");

        yield* post(host, "collectOperation", { id: "op-1" });

        const gone = yield* finished(host, "op-1");

        expect(sent.status).toBe(200);
        expect(decodeReport(sent.body).id).toBe("op-1");
        expect(done).toMatchObject({ status: "done", boot: operations.boot });
        expect(gone.status).toBe("absent");
        expect(fake.images.get("dev")).toBe(image);
      })
  );

  it.effect("a report carries the failure, typed, over the route", () =>
    Effect.gen(function* () {
      const host = yield* serve();
      const { fake } = host;

      fake.failNext("create", new Internal({ message: "no disk" }));

      yield* deliver(host, made("op-1"));

      const report = yield* finished(host, "op-1");

      expect(report.status).toBe("failed");
      expect(report.error).toBeInstanceOf(Internal);
    })
  );

  it.effect("an older operation for the same machine answers Conflict", () =>
    Effect.gen(function* () {
      const host = yield* serve();

      yield* deliver(host, made("op-1", 2));

      const lower = yield* deliver(host, made("op-2", 1));

      expect(lower.status).toBe(409);
      expect(lower.body).toContain('"_tag":"Conflict"');
    })
  );

  it.effect("cancel over the route cuts a step short", () =>
    Effect.gen(function* () {
      const host = yield* serve();
      const { fake } = host;
      const { entered } = fake.holdNext("create");

      yield* deliver(host, made("op-1"));
      yield* entered;
      yield* post(host, "cancelOperation", { id: "op-1" });

      expect((yield* finished(host, "op-1")).status).toBe("cancelled");
    })
  );

  it.effect(
    "a read answers each machine's state, and capacity and sizes what the runtime holds",
    () =>
      Effect.gen(function* () {
        const host = yield* serve();

        yield* deliver(host, made("op-1"));

        const { outcome } = yield* finished(host, "op-1");

        const ref = {
          ...dev,
          handle: outcome.handle,
        };

        const states = yield* post(host, "readMachines", {
          machines: [target, { name: "gone", instance: dev.instance }],
        });

        const sizes = yield* post(host, "readSizes", {
          target: { ...target, handle: outcome.handle },
        });

        const capacity = yield* post(host, "readCapacity", { machines: [ref] });

        expect(JSON.parse(states.body)).toStrictEqual([
          { name: "dev", state: "running" },
          { name: "gone", state: "missing" },
        ]);
        expect(JSON.parse(sizes.body)).toMatchObject(initialSizes);
        expect(JSON.parse(capacity.body)).toContainEqual({
          resource: "cpu",
          used: initialSizes.cpu,
        });
      })
  );

  it.effect(
    "a host's journal holds each step's end with its operation, and no line for a request it answers",
    () =>
      Effect.gen(function* () {
        const logged: string[] = [];

        const host = yield* serve({
          logger: Logger.make(({ message, logLevel }) =>
            logged.push(`${logLevel} ${[message].flat().join(" ")}`)
          ),
        });

        yield* deliver(host, made("op-1"));

        const { outcome } = yield* finished(host, "op-1");

        yield* post(host, "readHost", {});
        yield* post(host, "collectOperation", { id: "op-1" });

        host.fake.failNextObserve(
          new Internal({ message: "smolvm didn't answer" })
        );

        const failed = yield* post(host, "readMachines", {
          machines: [
            { name: "dev", instance: dev.instance, handle: outcome.handle },
          ],
        });

        const refused = yield* deliver(host, made("op-2", 1));

        host.fake.dieNextObserve();

        const died = yield* post(host, "readMachines", {
          machines: [
            { name: "dev", instance: dev.instance, handle: outcome.handle },
          ],
        });

        expect([failed.status, refused.status, died.status]).toStrictEqual([
          500, 409, 500,
        ]);
        expect(logged).toStrictEqual([
          "Info make machine dev done, operation op-1",
          expect.stringMatching(
            /^Error a request answered Internal .*smolvm didn't answer/su
          ),
          expect.stringMatching(
            /^Error the smolvm runtime's read died:\n.*observe blew up/su
          ),
          expect.stringMatching(
            /^Error a request answered Internal .*read died/su
          ),
        ]);
      })
  );

  it.effect(
    "a step's journal line holds the step's own fields alone, on one line, and neither logs nor reports provider output",
    () =>
      Effect.gen(function* () {
        const logged: Array<{
          readonly line: string;
          readonly annotations: string;
          readonly spans: number;
          readonly hasRequest: boolean;
        }> = [];

        const host = yield* serve({
          logger: Logger.make(({ message, fiber }) =>
            logged.push({
              line: [message].flat().join(" "),
              annotations: JSON.stringify(
                fiber.getRef(References.CurrentLogAnnotations)
              ),
              spans: fiber.getRef(References.CurrentLogSpans).length,
              hasRequest: Option.isSome(
                Context.getOption(
                  fiber.context,
                  HttpServerRequest.HttpServerRequest
                )
              ),
            })
          ),
        });

        host.fake.failNext(
          "create",
          new Internal({
            message: "builder exited 1; its last output:\nTOKEN=one\ntwo",
          })
        );

        yield* deliver(host, made("op-1"));

        const { error } = yield* finished(host, "op-1");

        const step = logged.filter(({ line }) => line.includes("op-1"));

        expect(error?.message).not.toContain("TOKEN=one");
        expect(step).toStrictEqual([
          {
            line: "make machine dev failed, operation op-1: The host could not prepare the builder",
            annotations: JSON.stringify({
              operation: "op-1",
              step: "make",
              machine: "dev",
            }),
            spans: 0,
            hasRequest: false,
          },
        ]);
      })
  );

  it.effect("a malformed operation is refused and runs nothing", () =>
    Effect.gen(function* () {
      const host = yield* serve();
      const { fake } = host;

      const operation = made("op-1");

      const tooLong = yield* post(host, "runOperation", {
        ...operation,
        step: {
          ...operation.step,
          machine: { ...dev, name: "a".repeat(64) },
        },
      });

      expect(tooLong.status).toBe(400);
      expect(tooLong.body).toContain('"_tag":"InvalidInput"');
      expect(fake.calls).toStrictEqual([]);
    })
  );

  it.effect(
    "every action refuses Origin and missing or incompatible versions; session upgrades also refuse the wrong protocol",
    () =>
      Effect.gen(function* () {
        const host = yield* serve();
        const { fake } = host;
        const bodies = bodiesFor(yield* bootOf(host));

        const refusals = [
          {
            headers: {},
            says: `no ${versionHeader} header; this host runs clankerbox ${version}`,
          },
          {
            headers: versioned(bump(1)),
            says: `this host runs clankerbox ${version} and the caller is ${bump(1)}; their major.minor must match`,
          },
          {
            headers: { ...versioned(version), origin: "https://example.com" },
            says: `this host takes no request that carries Origin, as a browser's does, and this one carries https://example.com`,
          },
        ];

        for (const { name } of routes) {
          expect(
            (yield* post(host, name, bodies[name], undefined, "")).status,
            name
          ).toBe(404);
          expect(
            (yield* post(host, name, bodies[name], undefined, "/members/other"))
              .status,
            name
          ).toBe(403);

          for (const { headers, says } of refusals) {
            const answer = yield* post(host, name, bodies[name], headers);

            expect(answer.status, name).toBe(400);
            expect(decodeInvalid(answer.body).message, name).toContain(says);
          }
        }

        const wrongProtocol = yield* post(host, "session", bodies.session, {
          ...versioned(version),
          upgrade: "clankerbox-session-v2",
        });

        expect(wrongProtocol.status).toBe(400);
        expect(decodeInvalid(wrongProtocol.body)._tag).toBe("Invalid");

        const calls = [...fake.calls];
        const observed = [...fake.observed];
        const served = yield* post(host, "runOperation", bodies.runOperation);

        expect(calls).toStrictEqual([]);
        expect(observed).toStrictEqual([]);
        expect(served.status).toBe(200);
      })
  );

  it.effect("a request of the host's release at another patch is served", () =>
    Effect.gen(function* () {
      const host = yield* serve();

      const answer = yield* deliver(host, made("op-1"), versioned(bump(2)));

      expect(answer.status).toBe(200);
    })
  );

  it.effect(
    "a step whose caller disconnects still finishes and is reported",
    () =>
      Effect.gen(function* () {
        const host = yield* serve();
        const { fake } = host;
        const { release, entered } = fake.holdNext("create");

        yield* deliver(host, made("op-1"));
        yield* entered;

        const reading = yield* Deferred.make<undefined>();
        host.server.once("request", (request) => {
          request.once("end", () => {
            Deferred.doneUnsafe(reading, Effect.undefined);
          });
        });
        const waiting = yield* Effect.forkChild(finished(host, "op-1"));

        yield* Deferred.await(reading);
        yield* Fiber.interrupt(waiting);

        expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);

        yield* release;

        expect((yield* finished(host, "op-1")).status).toBe("done");
        expect(fake.calls).toContain("create dev");
      })
  );
});

const ended = (host: Member, id: string) =>
  finished(host, id).pipe(
    Effect.repeat({
      until: ({ status }) => status !== "running",
      schedule: Schedule.spaced("50 millis"),
    })
  );

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a rented step runs whole: a later step of its machine cuts it short only once the provider call it waits on has answered",
    () =>
      Effect.gen(function* () {
        const host = yield* startBoatHost(yield* scratch);
        const { fake } = host;

        yield* deliver(host, made("op-1", 1, boatImage));

        const { handle } = (yield* ended(host, "op-1")).outcome;

        const machine = {
          ...dev,
          ...(handle === undefined ? {} : { handle }),
        };

        const stop = { _tag: "stop", machine } as const;

        yield* deliver(host, { id: "op-2", sequence: 2, step: stop });
        yield* ended(host, "op-2");

        yield* deliver(host, {
          id: "op-3",
          sequence: 3,
          step: { _tag: "start", wake: true, machine, machines: [] },
        });
        yield* host.resumed;
        yield* deliver(host, { id: "op-4", sequence: 4, step: stop });

        const held = yield* finished(host, "op-3");

        yield* host.settle;

        const stopped = yield* ended(host, "op-4");

        expect([held.status, stopped.status]).toStrictEqual([
          "running",
          "done",
        ]);
        expect(fake.sandboxes.get(handle ?? "")?.running).toBe(false);
      }),
    30_000
  );
});
