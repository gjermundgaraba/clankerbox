import type { Server } from "node:http";

import { stoppingStatus } from "@clankerbox/host-contract";
import { nodeServer } from "@clankerbox/host-contract/serving";
import type { ServerLayer } from "@clankerbox/host-contract/serving";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import { Layer } from "effect";
import type { FileSystem, Path } from "effect";
import type { HttpServer } from "effect/http";

import * as Operations from "../operations.ts";
import * as Relay from "../platform/relay.ts";
import * as Reach from "../reach.ts";
import type { CannotStart, Runtime } from "../runtime.ts";
import { publishAddress } from "../settings.ts";
import type { HostSettings } from "../settings.ts";
import type { HostConfig } from "./config.ts";
import { serving } from "./routes.ts";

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

export const hostServer = (config: Pick<HostConfig, "listen" | "tls">) =>
  nodeServer(config, refuseUnrouted);

export const hostLayer = <E, R>(
  config: HostSettings & Pick<HostConfig, "callers">,
  runtime: Layer.Layer<Runtime, E, R>,
  server: ServerLayer
): Layer.Layer<
  HttpServer.HttpServer | Operations.Operations | Reach.Reaches | Runtime,
  HostError | CannotStart | E,
  R | FileSystem.FileSystem | Path.Path
> =>
  serving(config).pipe(
    Layer.provideMerge(server),
    Layer.provideMerge(Operations.layer(config)),
    Layer.provideMerge(
      Reach.layer(publishAddress(config), config.machinePorts)
    ),
    Layer.provide(Relay.layer),
    Layer.provideMerge(runtime)
  );
