import { request as local } from "node:http";
import { request as remote } from "node:https";

import { connectHost, serve } from "@clankerbox/serving";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  testTls,
  callerToken,
  hostToken,
} from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { Context, Deferred, Effect, Layer, Redacted, Option } from "effect";
import type { HttpClient } from "effect/http";
import {
  HttpServer,
  HttpServerRequest,
  HttpRouter,
  HttpServerResponse,
} from "effect/http";
import { expect } from "vite-plus/test";

import { clientOf, eventually, running } from "../support.ts";

const bearer = (token: Redacted.Redacted) => `Bearer ${Redacted.value(token)}`;

const headers = {
  [versionHeader]: version,
  upgrade: "clankerbox-host",
  connection: "Upgrade",
  "clankerbox-host": "linux",
  authorization: bearer(hostToken),
};

const status = (
  to: string,
  fields: Record<string, string | string[]>,
  action = false
) =>
  Effect.callback<number | undefined, Error>((resume) => {
    const options = {
      method: action ? "POST" : "GET",
      path: action ? "/api/listHosts" : "/connect",
      headers: fields,
    };

    const req = to.startsWith("/")
      ? local({ ...options, socketPath: to })
      : remote(to, options);

    req.once("response", (response) => {
      response.destroy();
      resume(Effect.succeed(response.statusCode));
    });
    req.once("upgrade", (response, socket) => {
      socket.destroy();
      resume(Effect.succeed(response.statusCode));
    });
    req.on("error", (error) => {
      resume(Effect.fail(error));
    });
    req.end(action ? "{}" : undefined);

    return Effect.sync(() => {
      req.destroy();
    });
  });

const linux = { id: "linux", token: hostToken };

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "the host upgrade requires an unambiguous, approved host on both transports; a host cannot act as a client",
    () =>
      Effect.gen(function* () {
        const socket = `${yield* scratch}/private`;

        for (const path of [socket, undefined]) {
          const { url } = yield* running({
            hosts: [],
            members: [linux],
            ...(path === undefined ? {} : { socket: path }),
          });

          const target = path ?? url;
          const { authorization, ...without } = headers;
          expect(yield* status(target, without)).toBe(401);
          expect(
            yield* status(target, {
              ...headers,
              authorization: bearer(callerToken),
            })
          ).toBe(401);
          expect(
            yield* status(target, {
              ...headers,
              "clankerbox-host": "unapproved",
            })
          ).toBe(401);
          expect(
            yield* status(target, {
              ...headers,
              origin: "https://other.invalid",
            })
          ).toBe(400);
          expect(
            yield* status(target, { ...headers, upgrade: "clankerbox-session" })
          ).toBe(400);
          expect(
            yield* status(target, { ...headers, "content-length": "1" })
          ).toBe(400);
          expect(
            yield* status(target, {
              ...headers,
              authorization: [authorization, authorization],
            })
          ).toBe(400);
          expect(
            yield* status(
              target,
              {
                authorization,
                [versionHeader]: version,
                "content-type": "application/json",
              },
              true
            )
          ).toBe(401);
          expect(yield* status(target, headers)).toBe(101);
        }
      })
  );

  it.effect(
    "the link drops handshake context and refuses the first reply past expiry, even before the timer wakes",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<{
          hasRequest: boolean;
          client: HttpClient.HttpClient;
        }>();

        let live = true;

        const address = yield* Layer.build(
          serve(
            { address: "127.0.0.1", port: 0, tls: testTls, callers: [] },
            Layer.empty,
            (id, token) =>
              Effect.succeed(
                id === "linux" &&
                  Redacted.value(token) === Redacted.value(hostToken)
                  ? {
                      valid: () => live,
                      revoked: Effect.never,
                      close: () => undefined,
                      ready: ({ read: client }) =>
                        Effect.withFiber((fiber) =>
                          Effect.asVoid(
                            Deferred.succeed(ready, {
                              client,
                              hasRequest: Option.isSome(
                                Context.getOption(
                                  fiber.context,
                                  HttpServerRequest.HttpServerRequest
                                )
                              ),
                            })
                          )
                        ),
                    }
                  : 401
              )
          )
        );

        const url = HttpServer.formatAddress(
          Context.get(address, HttpServer.HttpServer).address
        ).replace("http:", "https:");

        yield* Layer.build(
          connectHost(
            "linux",
            { url },
            hostToken,
            HttpRouter.add(
              "GET",
              "/test",
              Effect.sync(() => {
                live = false;

                return HttpServerResponse.text("late");
              })
            )
          )
        );
        const { hasRequest, client } = yield* Deferred.await(ready);
        expect(hasRequest).toBe(false);

        const late = yield* Effect.result(
          client.get("http://host.invalid/test", {
            headers: { [versionHeader]: version },
          })
        );

        expect(live).toBe(false);
        expect(late._tag).toBe("Failure");
      })
  );

  it.effect(
    "only authenticated incompatibility reaches inventory, and a duplicate cannot displace a live host",
    () =>
      Effect.gen(function* () {
        const { url, hosts } = yield* running({ members: [linux] });
        const client = yield* clientOf(url);
        const wrong = { ...headers, [versionHeader]: "0.4.0" };
        expect(
          yield* status(url, { ...wrong, authorization: bearer(callerToken) })
        ).toBe(401);
        expect((yield* client.listHosts())[1]?.state).toBe("unreachable");
        expect(yield* status(url, wrong)).toBe(400);
        const { unreported } = yield* client.getCapacity();
        expect(unreported[0]?.problem).toContain("0.4.0");
        expect(unreported).toMatchObject([
          {
            host: "linux",
            state: "incompatible",
          },
        ]);
        const host = hosts[0]!;

        const duplicate = {
          ...headers,
          authorization: bearer(host.token),
          "clankerbox-host": host.id,
        };

        expect(yield* status(url, duplicate)).toBe(409);
        expect(
          yield* status(url, { ...duplicate, [versionHeader]: "0.4.0" })
        ).toBe(409);

        const route = HttpRouter.add(
          "POST",
          "/members/linux/host/readHost",
          HttpServerResponse.jsonUnsafe({
            id: "somebody-else",
            traits: { runtime: "smolvm", platform: "linux" },
            version,
            runtimeVersion: "fake",
            baseSources: {},
            boot: "b00t",
          })
        );

        yield* Layer.build(connectHost("linux", { url }, hostToken, route));

        const seen = yield* eventually(
          client.listHosts(),
          ([, old]) => old?.problem?.includes("somebody-else") === true
        );

        expect(seen.map((entry) => entry.state)).toStrictEqual([
          "up",
          "incompatible",
        ]);
      })
  );
});
