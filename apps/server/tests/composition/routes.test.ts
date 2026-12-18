import { mintToken, readCallers } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  Client,
  Http,
  Internal,
  Invalid,
  version,
  versionHeader,
} from "@gjermundgaraba/clankerbox-sdk";
import { http } from "@gjermundgaraba/clankerbox-sdk/node";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { callerToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Effect, Exit, Fiber, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import { expect } from "vite-plus/test";

import { doubled } from "../resources.ts";
import {
  clientOf,
  eventually,
  plane,
  running,
  seed,
  request as spec,
} from "../support.ts";

const authorized = { authorization: `Bearer ${Redacted.value(callerToken)}` };

const versioned = (sent: string) => ({ ...authorized, [versionHeader]: sent });

const bump = (part: 1 | 2) =>
  version
    .split(".")
    .map((value, index) => (index === part ? String(Number(value) + 1) : value))
    .join(".");

const routes = [...Http.actions, { name: "session" }] as const;

const post = Effect.fnUntraced(function* (
  url: string,
  name: string,
  body: Schema.Json,
  headers: Record<string, string> = versioned(version)
) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upgrade = name === "session";
  const path = upgrade ? "/session" : `/api/${name}`;

  const response = yield* client.post(`${url}${path}`, {
    headers: upgrade
      ? { connection: "Upgrade", upgrade: "clankerbox-session", ...headers }
      : headers,
    body: HttpBody.jsonUnsafe(body),
  });

  return {
    status: response.status,
    body: response.status === 101 ? "" : yield* response.text,
  };
}, Effect.provide(http));

const createRaw = (url: string, headers?: Record<string, string>) =>
  post(
    url,
    "createMachine",
    { ...spec, requestId: crypto.randomUUID() },
    headers
  );

const decodeInvalid = Schema.decodeUnknownSync(Schema.fromJsonString(Invalid));

const decodeUnauthenticated = Schema.decodeUnknownSync(
  Schema.fromJsonString(Action.Unauthenticated)
);

const bearing = (token: Redacted.Redacted) => ({
  ...versioned(version),
  authorization: `Bearer ${Redacted.value(token)}`,
});

const callersFile = (...lines: string[]) =>
  Effect.gen(function* () {
    const file = `${yield* scratch}/callers`;

    yield* write(file, `${lines.join("\n")}\n`);

    return file;
  });

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "the SDK's client drives a machine's lifecycle, a resize included, on a served control plane",
    () =>
      Effect.gen(function* () {
        const { url } = yield* running();
        const client = yield* clientOf(url);

        const hosts = yield* client.listHosts();
        yield* seed(client);
        const { machine: made } = yield* client.createMachine(spec);
        const { machine: stopped } = yield* client.stopMachine({ id: made.id });

        const { machine: resized } = yield* client.resizeMachine({
          id: made.id,
          ...doubled,
        });

        const { machine: started } = yield* client.startMachine({
          id: made.id,
        });

        const listed = yield* client.listMachines();

        yield* client.deleteMachine({ id: made.id });

        const gone = yield* Effect.flip(client.getMachine({ id: made.id }));

        expect(hosts).toStrictEqual([
          {
            id: "smolvm",
            state: "up",
            runtime: "smolvm",
            version,
            runtimeVersion: "fake",
            bases: ["ubuntu"],
            platform: "linux",
          },
        ]);
        expect(made).toMatchObject({ state: "running" });
        expect(stopped.state).toBe("stopped");
        expect([resized.cpu, resized.memoryMiB, resized.diskGiB]).toStrictEqual(
          [4, 8192, 80]
        );
        expect(started.state).toBe("running");
        expect(listed.map(({ id }) => id)).toStrictEqual([made.id]);
        expect(gone._tag).toBe("NotFound");
      })
  );

  it.effect(
    "the hosts list says which host is up, draining or unreachable, and why",
    () =>
      Effect.gen(function* () {
        const served = yield* running({
          hosts: [{ id: "one" }, { id: "two" }, { id: "three" }],
          draining: ["two"],
        });

        yield* served.hosts[2]!.dispose;

        const client = yield* clientOf(served.url);
        const [up, draining, down] = yield* client.listHosts();

        expect(up).toMatchObject({
          id: "one",
          state: "up",
          runtime: "smolvm",
        });
        expect(draining).toMatchObject({ id: "two", state: "draining" });
        expect(down).toMatchObject({
          id: "three",
          state: "unreachable",
          bases: [],
        });
        expect(down?.problem).toContain("three");
      })
  );

  it.effect(
    "the control plane sends each host its own token: a host that takes it is up and runs a create, one given another host's token is unreachable and says why",
    () =>
      Effect.gen(function* () {
        const linux = mintToken("host", "cp");
        const mac = mintToken("host", "cp");

        const served = yield* running({
          hosts: [
            {
              id: "linux",
              options: {
                callers: yield* readCallers(yield* callersFile(linux.line)),
              },
              token: linux.token,
            },
            {
              id: "mac",
              options: {
                callers: yield* readCallers(yield* callersFile(mac.line)),
              },
              token: linux.token,
            },
          ],
        });

        const client = yield* clientOf(served.url);
        const [up, refused] = yield* client.listHosts();

        expect(up).toMatchObject({ id: "linux", state: "up" });
        expect(refused).toMatchObject({ id: "mac", state: "unreachable" });
        expect(refused?.problem).toContain(
          "host mac refused the control plane's token"
        );

        yield* seed(client);
        const { machine: made } = yield* client.createMachine(spec);
        expect(made.state).toBe("running");
        expect(served.hosts[0]!.fake.machines.has(made.id)).toBe(true);
      })
  );

  it.effect(
    "capacity counts each host's machines; a host whose runtime can't be read is named, and still placed on",
    () =>
      Effect.gen(function* () {
        const served = yield* running({
          runtime: { runtime: { ramBudgetMib: 16_384 } },
        });

        const { fake } = served.hosts[0]!;
        const client = yield* clientOf(served.url);
        const before = yield* client.getCapacity();

        yield* seed(client);
        const { machine: made } = yield* client.createMachine(spec);

        const after = yield* client.getCapacity();

        fake.failNext(
          "capacity",
          new Internal({ message: "smolvm machine status didn't answer" })
        );

        const unread = yield* client.getCapacity();
        const hosts = yield* client.listHosts();
        const { machine: placed } = yield* client.createMachine(spec);

        expect(before).toStrictEqual({
          usage: [
            { host: "smolvm", resource: "cpu", used: 0 },
            { host: "smolvm", resource: "memoryMiB", limit: 16_384, used: 0 },
          ],
          unreported: [],
        });
        expect(after.usage).toStrictEqual([
          { host: "smolvm", resource: "cpu", used: 2 },
          { host: "smolvm", resource: "memoryMiB", limit: 16_384, used: 4096 },
        ]);
        expect(unread).toStrictEqual({
          usage: [],
          unreported: [
            {
              host: "smolvm",
              state: "unreachable",
              problem: "smolvm machine status didn't answer",
            },
          ],
        });
        expect(hosts.map(({ id }) => id)).toStrictEqual(["smolvm"]);
        expect(placed.id).not.toBe(made.id);
      })
  );

  it.effect(
    "a raw create whose snapshot name is too long is InvalidInput, and makes nothing",
    () =>
      Effect.gen(function* () {
        const { url, hosts, store } = yield* running();
        const calls = [...hosts[0]!.fake.calls];

        const tooLong = yield* post(url, "createMachine", {
          ...spec,
          snapshot: "a".repeat(64),
        });

        expect(tooLong.status).toBe(400);
        expect(tooLong.body).toContain('"_tag":"InvalidInput"');
        expect(yield* store.machines).toStrictEqual([]);
        expect(hosts[0]!.fake.calls).toStrictEqual(calls);
      })
  );

  it.effect(
    "a raw exec whose argument, user or environment value holds a NUL byte is InvalidInput, and reaches no host",
    () =>
      Effect.gen(function* () {
        const { url, hosts } = yield* running();

        const client = yield* clientOf(url);
        yield* seed(client);

        const {
          machine: { id },
        } = yield* client.createMachine(spec);

        const calls = [...hosts[0]!.fake.calls];

        const answers = yield* Effect.forEach(
          [
            { id, argv: ["echo", "a\0b"] },
            { id, argv: ["true"], user: "ad\0min" },
            { id, argv: ["true"], env: { TOKEN: "sekret-value\0" } },
          ],
          (body) => post(url, "execMachine", body)
        );

        for (const answer of answers) {
          expect(answer.status).toBe(400);
          expect(answer.body).toContain('"_tag":"InvalidInput"');
          expect(answer.body).toContain("NUL");
          expect(answer.body).not.toContain("sekret-value");
        }

        expect(hosts[0]!.fake.calls).toStrictEqual(calls);
      })
  );

  it.effect(
    "every action refuses Origin and missing or incompatible versions; session upgrades also refuse the wrong protocol",
    () =>
      Effect.gen(function* () {
        const { url, hosts, store } = yield* running();

        yield* seed(yield* clientOf(url));
        expect((yield* createRaw(url)).status).toBe(200);

        const row = yield* eventually(
          store.machines,
          ([machine]) => machine?.state === "made.settled"
        );

        const calls = [...hosts[0]!.fake.calls];

        const body = { id: row[0]!.name };

        for (const { name } of routes) {
          for (const [headers, says] of [
            [authorized, /no clankerbox-version header/u],
            [versioned(bump(1)), /their major\.minor must match/u],
            [
              { ...versioned(version), origin: url },
              /takes no request that carries Origin/u,
            ],
          ] as const) {
            const answer = yield* post(url, name, body, headers);

            expect(answer.status, name).toBe(400);
            expect(decodeInvalid(answer.body).message, name).toMatch(says);
          }
        }

        const wrongProtocol = yield* post(url, "session", body, {
          ...versioned(version),
          upgrade: "clankerbox-session-v2",
        });

        expect(wrongProtocol.status).toBe(400);
        expect(decodeInvalid(wrongProtocol.body)._tag).toBe("Invalid");

        expect(yield* store.machines).toStrictEqual(row);
        expect(hosts[0]!.fake.calls).toStrictEqual(calls);
      })
  );

  it.effect(
    "a request of the control plane's release at another patch is served",
    () =>
      Effect.gen(function* () {
        const { url, store } = yield* running();
        yield* seed(yield* clientOf(url));
        const created = yield* createRaw(url, versioned(bump(2)));
        expect(created.status).toBe(200);
        expect(yield* store.machines).toHaveLength(1);
      })
  );

  it.effect(
    "the SDK's client of another release reads the control plane's Invalid on every call kind",
    () =>
      Effect.gen(function* () {
        const { url, hosts, store } = yield* running();
        const calls = [...hosts[0]!.fake.calls];

        const older = FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
              const request = new Request(input, init);

              request.headers.set(versionHeader, bump(1));

              return await fetch(request);
            })
          )
        );

        const errors = yield* Effect.flatMap(
          Client.make({ url, token: callerToken }),
          (client) =>
            Effect.all([
              Effect.flip(client.listHosts()),
              Effect.flip(client.listMachines()),
              Effect.flip(client.getMachine({ id: "dev" })),
              Effect.flip(client.createMachine(spec)),
            ])
        ).pipe(Effect.provide(older));

        for (const error of errors) {
          expect(error._tag).toBe("Invalid");
          expect(error.message).toContain(`the caller is ${bump(1)}`);
        }

        expect(yield* store.machines).toStrictEqual([]);
        expect(hosts[0]!.fake.calls).toStrictEqual(calls);
      })
  );

  it.effect("a read of a snapshot that doesn't exist is NotFound", () =>
    Effect.gen(function* () {
      const { url } = yield* running();

      const answer = yield* post(url, "getSnapshot", { id: "nope" });

      expect(answer.status).toBe(404);
      expect(answer.body).toContain('"_tag":"NotFound"');
    })
  );

  it.effect(
    "a create whose client goes away still finishes and records its outcome",
    () =>
      Effect.gen(function* () {
        const { url, hosts, store } = yield* running();
        const [host] = hosts;
        const client = yield* clientOf(url);
        yield* seed(client);
        const { release, entered } = host!.fake.holdNext("create");

        const sent = yield* Effect.forkChild(client.createMachine(spec));

        yield* entered;
        yield* Fiber.interrupt(sent);

        expect(Exit.hasInterrupts(yield* Fiber.await(sent))).toBe(true);

        yield* release;

        const [row] = yield* eventually(
          store.machines,
          ([machine]) => machine?.state === "made.settled"
        );

        expect(row?.state).toBe("made.settled");
        expect(host!.fake.calls).toContain(`exec ${row?.name}`);
      })
  );
  it.effect(
    "with tokens, every action refuses a missing or invalid bearer token with 401, as does a session upgrade",
    () =>
      Effect.gen(function* () {
        const { token: laptop, line } = mintToken("caller", "laptop");
        const misplaced = mintToken("host", "cp");

        const { url, hosts, store } = yield* running({
          callers: yield* callersFile(line, misplaced.line),
        });

        const stranger = mintToken("caller", "laptop").token;

        yield* seed(yield* clientOf(url, { token: laptop }));
        expect((yield* createRaw(url, bearing(laptop))).status).toBe(200);

        const row = yield* eventually(
          store.machines,
          ([machine]) => machine?.state === "made.settled"
        );

        const calls = [...hosts[0]!.fake.calls];

        const body = { id: row[0]!.name };

        for (const { name } of routes) {
          for (const [headers, says] of [
            [{ [versionHeader]: version }, /carries none/u],
            [bearing(stranger), /no caller with this token/u],
            [bearing(misplaced.token), /no caller with this token/u],
            [
              {
                ...versioned(version),
                authorization: `Basic ${Redacted.value(laptop)}`,
              },
              /carries none/u,
            ],
          ] as const) {
            const answer = yield* post(url, name, body, headers);

            expect(answer.status, name).toBe(401);
            expect(decodeUnauthenticated(answer.body).message, name).toMatch(
              says
            );
          }
        }

        expect(yield* store.machines).toStrictEqual(row);
        expect(hosts[0]!.fake.calls).toStrictEqual(calls);
      })
  );

  it.effect(
    "removing a caller takes effect on restart and the SDK explains the refusal",
    () =>
      Effect.gen(function* () {
        const laptop = mintToken("caller", "laptop");
        const kept = mintToken("caller", "other");
        const callers = yield* callersFile(laptop.line, kept.line);
        const plan = yield* plane({ callers });
        const first = yield* plan.start();
        yield* write(callers, kept.line);
        expect(
          yield* (yield* clientOf(first.url, {
            token: laptop.token,
          })).listMachines()
        ).toStrictEqual([]);
        yield* first.crash;
        const second = yield* plan.start();
        yield* Effect.addFinalizer(() => second.crash);

        const refused = yield* Effect.flip(
          (yield* clientOf(second.url, { token: laptop.token })).listMachines()
        );

        expect(refused._tag).toBe("Invalid");
        expect(refused.message).toContain("clankerbox-server token add");
      })
  );
});
