import { Agent, request } from "node:http";
import type { Server } from "node:http";
import { duplexPair } from "node:stream";

import { memberServer } from "@clankerbox/serving";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Context, Effect, Layer, Logger } from "effect";

import { routes } from "../../src/composition/routes.ts";
import * as Operations from "../../src/operations.ts";
import type { Runtime } from "../../src/runtime.ts";
import type { HostSettings } from "../../src/settings.ts";
import { fakeRuntime } from "../fake-runtime.ts";
import { hostConfig } from "../support.ts";

export const unbound = Effect.fnUntraced(function* <E, R>(
  config: HostSettings,
  runtime: Layer.Layer<Runtime, E, R>
) {
  const context = yield* Layer.build(
    Operations.layer(config).pipe(Layer.provideMerge(runtime))
  );

  const server = yield* Effect.provideContext(
    memberServer(routes(config)),
    context
  );

  return {
    server,
    id: config.id,
    operations: Context.get(context, Operations.Operations),
  };
});

export const serve = Effect.fnUntraced(function* (options?: {
  readonly logger: Logger.Logger<unknown, unknown>;
}) {
  const dir = yield* scratch;
  const fake = fakeRuntime({ dir });

  const host = yield* unbound(hostConfig(dir), fake.layer).pipe(
    Effect.provide(Logger.layer(options ? [options.logger] : []))
  );

  return { ...host, fake };
});

const versioned = { [versionHeader]: version };

export const send = (
  server: Server,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = versioned
) =>
  Effect.callback<{ status: number | undefined; body: string }, Error>(
    (resume) => {
      const [client, peer] = duplexPair();
      const agent = new Agent();

      agent.createConnection = () => {
        server.emit("connection", peer);

        return client;
      };

      const fail = (error: Error) => {
        resume(Effect.fail(error));
      };

      const req = request(
        {
          agent,
          method,
          path,
          headers: { "content-type": "application/json", ...headers },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
          });
          response.once("error", fail);
          response.once("end", () => {
            resume(Effect.succeed({ status: response.statusCode, body: text }));
          });
        }
      );

      req.once("error", fail);
      req.once("upgrade", (response, socket) => {
        socket.destroy();
        resume(Effect.succeed({ status: response.statusCode, body: "" }));
      });
      req.end(JSON.stringify(body));

      return Effect.sync(() => {
        req.destroy();
        peer.destroy();
      });
    }
  );
