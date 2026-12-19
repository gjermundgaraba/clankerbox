import type { ServerResponse } from "node:http";
import { createServer } from "node:https";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  HttpApi,
  HttpApiClient,
  HttpApiEndpoint,
  HttpApiGroup,
} from "effect/http-api";
import { afterEach, describe, expect } from "vite-plus/test";

import { Client, retryable } from "../src/index.ts";
import * as NodeClient from "../src/node.ts";
import type { StubServer } from "./stub-server.ts";
import { testTls, callerToken } from "./tls.ts";

const stubs: StubServer[] = [];

const answering = (reply: (response: ServerResponse) => void) =>
  Effect.gen(function* () {
    const server = createServer(testTls, (request, response) => {
      request.resume();
      request.on("end", () => {
        reply(response);
      });
    });

    yield* Effect.acquireRelease(
      Effect.callback((resume) => {
        server.listen(0, "127.0.0.1", () => {
          resume(Effect.void);
        });
      }),
      () =>
        Effect.callback((resume) => {
          server.close(() => {
            resume(Effect.void);
          });
        })
    );

    const { port } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ port: Schema.Finite })
    )(server.address(), { onExcessProperty: "ignore" });

    return `https://127.0.0.1:${port}`;
  });

const cutOff = (response: ServerResponse) => {
  response.writeHead(200, {
    "content-type": "application/json",
    "content-length": "1000",
  });
  response.write('{"id":"dev",');
  setTimeout(() => {
    response.socket?.destroy();
  }, 20);
};

const calling = <A, E>(
  url: string,
  use: (client: Client.Interface) => Effect.Effect<A, E>
) =>
  Effect.flatMap(Client.Client, use).pipe(
    Effect.provide(NodeClient.layer({ url, token: callerToken }))
  );

describe("loopback", () => {
  afterEach(async () => {
    await Promise.all(
      stubs.splice(0).map(async (stub) => {
        await stub.dispose();
      })
    );
  });

  it.effect(
    "a refused connection is Unavailable through the Node transport",
    () =>
      Effect.gen(function* () {
        const error = yield* calling("https://127.0.0.1:1", (client) =>
          Effect.flip(client.startMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Unavailable");
        expect(retryable(error)).toBe(false);
        expect(error.message).toContain("ECONNREFUSED");
      })
  );

  it.effect(
    "a mutation whose connection drops partway through the reply is a lost reply",
    () =>
      Effect.gen(function* () {
        const url = yield* answering(cutOff);

        const error = yield* calling(url, (client) =>
          Effect.flip(client.startMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Unavailable");
        expect(retryable(error)).toBe(false);
        expect(error.message).toContain("may have run: look up request ");
      })
  );

  it.effect(
    "a read whose connection drops partway through the reply is Unavailable and retryable",
    () =>
      Effect.gen(function* () {
        const url = yield* answering(cutOff);

        const error = yield* calling(url, (client) =>
          Effect.flip(client.getMachine({ id: "dev" }))
        );

        expect(error._tag).toBe("Unavailable");
        expect(retryable(error)).toBe(true);
      })
  );

  it.effect(
    "a connection closed with no reply, as a stopping control plane closes one whose request came too late, is Unavailable through the Node transport: a read retryable, a mutation maybe run",
    () =>
      Effect.gen(function* () {
        const url = yield* answering((response) => {
          response.socket?.destroy();
        });

        const read = yield* calling(url, (client) =>
          Effect.flip(client.getMachine({ id: "dev" }))
        );

        const mutation = yield* calling(url, (client) =>
          Effect.flip(client.startMachine({ id: "dev" }))
        );

        expect(read).toMatchObject({ _tag: "Unavailable", readOnly: true });
        expect(retryable(read)).toBe(true);
        expect(mutation).toMatchObject({
          _tag: "Unavailable",
          readOnly: false,
        });
        expect(mutation.message).toMatch(
          /^no usable reply from the control plane to startMachine dev \(.+\); the action may have run: look up request [a-z0-9-]+$/u
        );
      }).pipe(Effect.scoped)
  );

  it.effect(
    "an unreadable success or refusal leaves the mutation uncertain: look up its request ID, never repeat it",
    () =>
      Effect.gen(function* () {
        for (const [status, body] of [
          [200, '{"id":"dev","status":"private-value"}'],
          [200, '{"id":"dev",'],
          [409, '{"_tag":"Held","message":"private-value"}'],
          [400, "<html>400</html>"],
          [404, "<html>404</html>"],
          [500, "<html>500</html>"],
          [503, "<html>503</html>"],
        ] as const) {
          let calls = 0;

          const url = yield* answering((response) => {
            calls += 1;
            response.writeHead(status, {
              "content-type": body.startsWith("<")
                ? "text/html"
                : "application/json",
            });
            response.end(body);
          });

          const error = yield* calling(url, (client) =>
            Effect.flip(
              client.deleteMachine({
                id: "dev",
                requestId: "remove",
                force: true,
              })
            )
          );

          expect(calls).toBe(1);
          expect(error, body).toMatchObject({
            _tag: "Unavailable",
            action: "deleteMachine",
            requestId: "remove",
            id: "dev",
            readOnly: false,
          });
          expect(error.operationId).toBeUndefined();
          expect(error.message).toContain(
            "may have run: look up request remove"
          );
          expect(error.message).not.toContain("private-value");
        }
      }).pipe(Effect.scoped)
  );

  it.effect(
    "the Node transport fails, not dies, with a StatusCode error on a page at a status the endpoint declares",
    () =>
      Effect.gen(function* () {
        class NotFound extends Schema.TaggedError<
          NotFound,
          { readonly brand: unique symbol }
        >()("NotFound", {}, { httpApiStatus: 404 }) {}

        const api = HttpApi.make("api").add(
          HttpApiGroup.make("g").add(
            HttpApiEndpoint.post("pause", "/pause", {
              success: Schema.Struct({ ok: Schema.Boolean }),
              error: NotFound,
            })
          )
        );

        const baseUrl = yield* answering((response) => {
          response.writeHead(404, { "content-type": "text/html" });
          response.end("<html>404</html>");
        });

        const exit = yield* Effect.exit(
          Effect.flatMap(HttpApiClient.make(api, { baseUrl }), (client) =>
            client.g.pause()
          ).pipe(Effect.provide(NodeHttpClient.layerNodeHttp))
        );

        expect(Exit.findErrorOption(exit)).toMatchObject({
          _tag: "Some",
          value: {
            _tag: "HttpClientError",
            reason: { _tag: "StatusCodeError" },
          },
        });
      }).pipe(Effect.scoped)
  );
});
