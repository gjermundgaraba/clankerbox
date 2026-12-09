import { nodeServer } from "@clankerbox/host-contract/serving";
import type { ServerLayer } from "@clankerbox/host-contract/serving";
import type { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Layer } from "effect";
import type { FileSystem } from "effect";
import type { HttpClient, HttpServer } from "effect/http";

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

export const controlPlaneServer = (
  config: Pick<ServerConfig, "listen" | "tls">
) => nodeServer(config);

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
    Layer.provideMerge(server),
    Layer.provideMerge(Templates.layer),
    Layer.provideMerge(Checkpoints.layer(config)),
    Layer.provideMerge(Machines.layer(config)),
    Layer.provideMerge(Hosts.layer(config.hosts)),
    Layer.provideMerge(Sqlite.layer(config)),
    Layer.provide(tailnet)
  );
