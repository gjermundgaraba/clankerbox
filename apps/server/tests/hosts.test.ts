import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { startHost } from "@gjermundgaraba/clankerbox-host/testing";
import { readTimeout, version } from "@gjermundgaraba/clankerbox-sdk";
import { exec } from "@gjermundgaraba/clankerbox-sdk/node";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { hostToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Result,
} from "effect";
import { HttpClient } from "effect/http";
import { expect } from "vite-plus/test";

import * as Hosts from "../src/hosts.ts";
import { listed } from "../src/hosts.ts";
import {
  clientOf,
  eventually,
  patched,
  request,
  seed,
  sessionAt,
  restartedHost,
  running,
  stubHost,
  tlsHost,
  stubInfo as info,
  withClient,
  web,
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
            expect.stringMatching(
              /^host smolvm didn't answer: the connection to it failed \(Transport error .+\)$/u
            ),
            "host smolvm answers again",
          ]);
        })
    );

    it.effect(
      "a host that answers a session open with 200 instead of upgrading logs one warning until it answers again",
      () =>
        Effect.gen(function* () {
          const lines: string[] = [];
          const url = yield* stubHost(200, { ...info, id: "flaky" });

          const served = yield* running({
            members: [{ id: "flaky", url, token: hostToken, draining: false }],
            logger: Logger.make(({ logLevel, message }) => {
              lines.push(`${logLevel} ${String(message)}`);
            }),
          });

          const client = yield* clientOf(served.url);

          yield* seed(client);

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* patched(served.store, dev, { host: "flaky" });

          const refused = Effect.flip(sessionAt(served.url, dev));

          yield* refused;
          yield* refused;
          yield* client.getCapacity();
          yield* refused;

          expect(
            lines.filter((line) => /^\w+ host flaky /u.test(line))
          ).toStrictEqual([
            expect.stringMatching(
              /^Warn host flaky didn't answer as the host contract says: .+ \(.*200 POST https:\/\/127\.0\.0\.1:\d+\/members\/flaky\/session\)\)$/u
            ),
            "Info host flaky answers again",
            expect.stringMatching(
              /^Warn host flaky didn't answer .+\/session\)\)$/u
            ),
          ]);
        })
    );
  }
);

const pageHost = (status: number) =>
  tlsHost((_incoming, response) => {
    response.writeHead(status, { "content-type": "text/html" });
    response.end(`<html><body>${status}</body></html>`);
  });

const readStatuses = new Set<number>([400, 403, 503]);

const listedAt = (url: string) =>
  Effect.gen(function* () {
    const hosts = yield* Hosts.make([
      { id: "old", url, token: hostToken, draining: false },
    ]);

    const [reached] = yield* hosts.reachAll;

    return reached === undefined ? undefined : listed(reached);
  }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp));

layer(NodeServices.layer, { excludeTestServices: true })(
  "a host the control plane can't use",
  (it) => {
    it.effect(
      "reads incompatible, saying why, when it is of another release, refuses ours, or answers in another contract",
      () =>
        Effect.gen(function* () {
          const older = yield* stubHost(200, { ...info, version: "0.39.4" });

          const refusing = yield* stubHost(400, {
            _tag: "Invalid",
            message: `this host runs clankerbox 0.42.0 and the caller is ${version}; their major.minor must match`,
          });

          const { platform: _, ...oldTraits } = info.traits;

          const another = yield* stubHost(200, {
            ...info,
            traits: oldTraits,
          });

          const seen = yield* Effect.forEach(
            [older, refusing, another],
            listedAt
          );

          expect(seen.map((host) => host?.state)).toStrictEqual([
            "incompatible",
            "incompatible",
            "incompatible",
          ]);
          expect(seen[0]?.problem).toContain("0.39.4");
          expect(seen[1]?.problem).toContain("0.42.0");
          expect(seen[2]?.problem).toContain("another contract");
        })
    );

    it.effect(
      "is called for nothing but the read that may find it upgraded",
      () =>
        Effect.gen(function* () {
          const asked: string[] = [];

          const url = yield* stubHost(
            200,
            { ...info, version: "0.39.4" },
            asked
          );

          const refused = yield* Effect.gen(function* () {
            const hosts = yield* Hosts.make([
              {
                id: "old",
                url: `${url}/mount/?query#fragment`,
                token: hostToken,
                draining: false,
              },
            ]);

            yield* hosts.reachAll;

            return yield* Effect.flip(
              hosts.call("old", (api) => api.readCapacity({ machines: [] }))
            );
          }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp));

          expect(refused._tag).toBe("Unsent");
          expect(refused.message).toContain("0.39.4");
          expect(asked).toStrictEqual(["/mount/members/old/host/readHost"]);
        })
    );

    it.effect(
      "refuses calls as unsent after a host changes its ID, until the right member answers",
      () =>
        Effect.gen(function* () {
          let answer = info;
          const url = yield* stubHost(200, info, [], () => answer);

          const refused = yield* Effect.gen(function* () {
            const hosts = yield* Hosts.make([
              { id: "old", url, token: hostToken, draining: false },
            ]);

            yield* hosts.read("old");

            answer = { ...info, id: "other" };

            expect((yield* hosts.reachAll).map(listed)).toMatchObject([
              { state: "incompatible" },
            ]);

            const failure = yield* Effect.flip(
              hosts.call("old", (api) => api.readCapacity({ machines: [] }))
            );

            answer = info;
            yield* hosts.read("old");
            yield* hosts.call("old", (api) =>
              api.readCapacity({ machines: [] })
            );

            return failure;
          }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp));

          expect(refused._tag).toBe("Unsent");
        })
    );

    it.effect(
      "an endpoint replaced after a good probe refuses the first session before dispatch",
      () =>
        Effect.gen(function* () {
          const { client, host, url, dir } = yield* withClient();
          yield* seed(client);

          const {
            machine: { id },
          } = yield* client.createMachine(request);

          yield* host.dispose;
          yield* startHost(`${dir}/other`, {
            id: "other",
            port: Number(new URL(host.url).port),
          });

          expect(yield* Effect.flip(sessionAt(url, id))).toMatchObject({
            _tag: "Unavailable",
            readOnly: true,
          });
          expect(yield* client.listHosts()).toMatchObject([
            { id: host.id, state: "incompatible" },
          ]);
        })
    );

    it.effect(
      "that answers with a page is unreachable by ID and status, never by URL, and the session open is unconfirmed",
      () =>
        Effect.gen(function* () {
          for (const status of [400, 403, 404, 500, 503] as const) {
            const url = yield* pageHost(status);

            const served = yield* running({
              members: [
                { id: "paged", url, token: hostToken, draining: false },
              ],
            });

            const client = yield* clientOf(served.url);
            const report = yield* client.getCapacity();

            yield* seed(client);

            const {
              machine: { id: dev },
            } = yield* client.createMachine(request);

            yield* patched(served.store, dev, { host: "paged" });

            const refusal = yield* Effect.flip(sessionAt(served.url, dev));

            expect(
              report.unreported.map(({ host, state }) => [host, state]),
              `${status}`
            ).toStrictEqual([["paged", "unreachable"]]);

            const prefix = `host paged didn't answer as the host contract says: it replied HTTP ${status}`;
            const unreadable = `${prefix} with a body the control plane couldn't read`;

            expect(report.unreported[0]?.problem).toBe(
              readStatuses.has(status)
                ? unreadable
                : `${prefix}, which the host contract doesn't declare`
            );
            expect(refusal, `${status}`).toMatchObject({
              _tag: "Unavailable",
              readOnly: false,
              message: unreadable,
            });
          }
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
            readOnly: false,
            message:
              "host smolvm is stopping: it replied HTTP 503 with no body, as a host's server does to each request while the host stops",
          });
          yield* Fiber.join(stopping);
        })
    );

    it.effect(
      "that refuses the connection is named by its ID alone, in capacity and in a session refusal",
      () =>
        Effect.gen(function* () {
          const served = yield* running({
            members: [
              {
                id: "gone",
                url: "https://127.0.0.1:1",
                token: hostToken,
                draining: false,
              },
            ],
          });

          const client = yield* clientOf(served.url);

          yield* seed(client);

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* patched(served.store, dev, { host: "gone" });

          const report = yield* client.getCapacity();

          const refusal = yield* Effect.flip(sessionAt(served.url, dev));

          expect([
            report.unreported[0]?.problem,
            refusal.message,
          ]).toStrictEqual([
            "host gone didn't answer: the connection to it failed",
            "host gone didn't answer: the connection to it failed",
          ]);
        })
    );

    it.effect(
      "whose call dies of a defect that isn't the HTTP client's dies of it, not read as unreachable",
      () =>
        Effect.gen(function* () {
          const bug = new Error("a bug under the host's API");

          const exit = yield* Effect.exit(
            Effect.gen(function* () {
              const hosts = yield* Hosts.make([
                {
                  id: "old",
                  url: "https://127.0.0.1:1",
                  token: hostToken,
                  draining: false,
                },
              ]);

              return yield* hosts.call("old", (api) => api.readHost({}));
            }).pipe(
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

    it.effect(
      "refuses before acceptance across silent batches but skips them for base builds when draining",
      () =>
        Effect.gen(function* () {
          let starting = true;
          let draining = false;

          const url = yield* tlsHost((_incoming, response) => {
            if (starting) {
              response.writeHead(503).end();
            }
          });

          const host = yield* startHost(yield* scratch);

          const silent = Array.from({ length: 9 }, (_, i) => ({
            id: `silent-${i}`,
            url,
            token: hostToken,
            get draining() {
              return draining;
            },
          }));

          const { url: server } = yield* running({
            hosts: [],
            members: [
              ...silent,
              { id: host.id, url: host.url, token: hostToken, draining: false },
            ],
          });

          const client = yield* clientOf(server, { noWait: true });
          const requestId = "silent-base";
          starting = false;

          expect(
            yield* Effect.flip(client.createSnapshot({ ...web, requestId }))
          ).toMatchObject({ _tag: "Unavailable", readOnly: true });
          expect(
            yield* Effect.flip(client.lookupRequest({ requestId }))
          ).toMatchObject({ _tag: "NotFound" });

          draining = true;
          const made = yield* client.createSnapshot({ ...web, requestId });
          expect(made.status).toBe("building");
        }),
      30_000
    );

    it.effect(
      "that doesn't answer is named unreachable in capacity within one read, and asked nothing more",
      () =>
        Effect.gen(function* () {
          const url = yield* tlsHost(() => {});

          const served = yield* running({
            members: [{ id: "silent", url, token: hostToken, draining: false }],
          });

          const client = yield* clientOf(served.url);
          const [took, report] = yield* Effect.timed(client.getCapacity());

          expect(
            report.unreported.map(({ host, state }) => [host, state])
          ).toStrictEqual([["silent", "unreachable"]]);
          expect(report.unreported[0]?.problem).toContain("didn't answer");
          expect(Duration.toMillis(took)).toBeLessThan(
            Duration.toMillis(readTimeout) + 3000
          );
        }),
      40_000
    );

    it.effect(
      "is named incompatible in capacity, saying why, and a session open on a machine there is Unavailable with nothing sent",
      () =>
        Effect.gen(function* () {
          const url = yield* stubHost(200, { ...info, version: "0.39.4" });

          const served = yield* running({
            members: [{ id: "old", url, token: hostToken, draining: false }],
          });

          const client = yield* clientOf(served.url);

          yield* seed(client);

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* patched(served.store, dev, { host: "old" });

          const report = yield* client.getCapacity();

          const refusal = yield* Effect.flip(sessionAt(served.url, dev));

          expect(
            report.unreported.map(({ host, state }) => [host, state])
          ).toStrictEqual([["old", "incompatible"]]);
          expect(report.unreported[0]?.problem).toContain("0.39.4");
          expect(refusal).toMatchObject({
            _tag: "Unavailable",
            readOnly: true,
          });
          expect(refusal.message).toContain("0.39.4");
        })
    );
  }
);
