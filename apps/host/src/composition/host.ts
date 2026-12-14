import type { Server } from "node:http";

import { stoppingStatus } from "@clankerbox/host-contract";
import { serve } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import { Layer } from "effect";
import type { FileSystem, Path } from "effect";
import type { HttpServer } from "effect/http";

import * as Operations from "../operations.ts";
import * as Relay from "../platform/relay.ts";
import * as Reach from "../reach.ts";
import type { CannotStart, Runtime } from "../runtime.ts";
import type { HostSettings } from "../settings.ts";
import { routes } from "./routes.ts";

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

export const hostLayer = <E, R>(
  config: HostSettings,
  runtime: Layer.Layer<Runtime, E, R>,
  listen: Listener
): Layer.Layer<
  HttpServer.HttpServer | Operations.Operations | Reach.Reaches | Runtime,
  HostError | CannotStart | E,
  R | FileSystem.FileSystem | Path.Path
> =>
  serve("host", listen, routes(config), refuseUnrouted).pipe(
    Layer.provideMerge(Operations.layer(config)),
    Layer.provideMerge(Reach.layer(config.publishAddress, config.machinePorts)),
    Layer.provide(Relay.layer),
    Layer.provideMerge(runtime)
  );
