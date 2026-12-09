import { closingServer } from "@clankerbox/host-contract/serving";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Layer } from "effect";
import type { FileSystem, Path } from "effect";
import type {
  Etag,
  HttpClient,
  HttpPlatform,
  HttpServer,
  HttpServerError,
} from "effect/http";

import * as Checkpoints from "../checkpoints.ts";
import * as Hosts from "../hosts.ts";
import * as Machines from "../machines.ts";
import * as Sqlite from "../platform/sqlite.ts";
import type { ServerSettings } from "../settings.ts";
import type { CannotStart, Store } from "../store.ts";
import type { Tailnet } from "../tailnet.ts";
import * as Templates from "../templates.ts";
import type { ServerConfig } from "./config.ts";
import { serving } from "./routes.ts";

export type ServerLayer = Layer.Layer<
  | HttpServer.HttpServer
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path,
  HttpServerError.ServeError
>;

export const controlPlaneServer = ({
  listen,
  tls,
}: Pick<ServerConfig, "listen" | "tls">) =>
  NodeHttpServer.layer(() => closingServer(tls), {
    host: listen.address,
    port: listen.port,
    disablePreemptiveShutdown: true,
  });

export const serverLayer = (
  config: ServerSettings & Pick<ServerConfig, "tokens">,
  server: ServerLayer,
  tailnet:
    | Layer.Layer<Tailnet, never, HttpClient.HttpClient>
    | Layer.Layer<never>
): Layer.Layer<
  | HttpServer.HttpServer
  | Machines.Machines
  | Checkpoints.Checkpoints
  | Templates.Templates
  | Hosts.Hosts
  | Store,
  CannotStart | Internal,
  HttpClient.HttpClient | FileSystem.FileSystem
> =>
  serving(config.tokens === true).pipe(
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
    Layer.provideMerge(Templates.layer),
    Layer.provideMerge(Checkpoints.layer(config)),
    Layer.provideMerge(Machines.layer(config)),
    Layer.provideMerge(Hosts.layer(config.hosts)),
    Layer.provideMerge(Sqlite.layer(config)),
    Layer.provide(tailnet)
  );
