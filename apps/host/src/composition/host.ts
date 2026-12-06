import type { Server } from "node:http";

import { stoppingStatus } from "@clankerbox/host-contract";
import { journal } from "@clankerbox/host-contract/journal";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import { closingServer } from "@gjermundgaraba/clankerbox-sdk/node";
import { Effect, Layer } from "effect";
import type { FileSystem, Path } from "effect";
import { HttpRouter } from "effect/http";
import type {
  Etag,
  HttpPlatform,
  HttpServer,
  HttpServerError,
} from "effect/http";

import type { PortProbe } from "../machine-ports.ts";
import * as Operations from "../operations.ts";
import * as BindProbe from "../platform/bind-probe.ts";
import * as Relay from "../platform/relay.ts";
import * as Reach from "../reach.ts";
import { Runtime } from "../runtime.ts";
import type { CannotStart } from "../runtime.ts";
import type { HostSettings } from "../settings.ts";
import type { HostConfig } from "./config.ts";
import { routes } from "./routes.ts";

export type ServerLayer = Layer.Layer<
  | HttpServer.HttpServer
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path,
  HttpServerError.ServeError
>;

const refuseUnrouted = (server: Server) => {
  let listenersBeforeRoutes = Infinity;

  server.once("listening", () => {
    listenersBeforeRoutes = server.listenerCount("request");
  });

  server.on("request", (_request, response) => {
    const routesTakenOff =
      server.listenerCount("request") <= listenersBeforeRoutes;

    if (routesTakenOff) {
      response.writeHead(stoppingStatus, { connection: "close" }).end();
    }
  });
};

export const hostServer = ({
  listen,
  tls,
}: Pick<HostConfig, "listen" | "tls">) =>
  NodeHttpServer.layer(
    () => {
      const server = closingServer(tls);
      refuseUnrouted(server);

      return server;
    },
    {
      host: listen.address,
      port: listen.port,
      disablePreemptiveShutdown: true,
    }
  );

const startedUp = Layer.effectDiscard(
  Effect.flatMap(Runtime, ({ startup }) => startup)
);

export const hostLayer = <E, R>(
  config: HostSettings & Pick<HostConfig, "callers">,
  runtime: Layer.Layer<Runtime, E, R>,
  server: ServerLayer
): Layer.Layer<
  HttpServer.HttpServer | Operations.Operations | Reach.Reaches | Runtime,
  HostError | CannotStart | E,
  Exclude<R, PortProbe> | FileSystem.FileSystem | Path.Path
> =>
  HttpRouter.serve(routes(config, config.callers), {
    disableLogger: true,
    middleware: journal,
  }).pipe(
    Layer.provideMerge(
      Layer.catchTag(server, "ServeError", (error) =>
        Layer.effectContext(
          Effect.fail(
            new Internal({
              message: `couldn't listen on ${config.listen.address}:${config.listen.port}: ${String(error.cause)}`,
            })
          )
        )
      )
    ),
    Layer.provideMerge(Operations.layer(config)),
    Layer.provideMerge(Reach.layer(config.machinePorts)),
    Layer.provide(Layer.mergeAll(BindProbe.layer, Relay.layer, startedUp)),
    Layer.provideMerge(Layer.provide(runtime, BindProbe.layer))
  );
