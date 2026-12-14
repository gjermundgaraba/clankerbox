import { serve } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import type { Internal, Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Layer } from "effect";
import type { FileSystem } from "effect";
import type { HttpClient, HttpServer } from "effect/http";

import * as Checkpoints from "../checkpoints.ts";
import * as Hosts from "../hosts.ts";
import * as Machines from "../machines.ts";
import * as Sqlite from "../platform/sqlite.ts";
import type { ServerSettings } from "../settings.ts";
import type { CannotStart, Store } from "../store.ts";
import * as Templates from "../templates.ts";
import { routes } from "./routes.ts";

export const serverLayer = (
  config: ServerSettings,
  listen: Listener
): Layer.Layer<
  | HttpServer.HttpServer
  | Machines.Machines
  | Checkpoints.Checkpoints
  | Templates.Templates
  | Hosts.Hosts
  | Store,
  CannotStart | Internal | Invalid,
  HttpClient.HttpClient | FileSystem.FileSystem
> =>
  serve("control plane", listen, routes).pipe(
    Layer.provideMerge(Templates.layer),
    Layer.provideMerge(Checkpoints.layer(config)),
    Layer.provideMerge(Machines.layer(config)),
    Layer.provideMerge(Hosts.layer(config.hosts)),
    Layer.provideMerge(Sqlite.layer(config))
  );
