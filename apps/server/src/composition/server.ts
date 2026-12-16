import { serve } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import type { Internal, Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Layer } from "effect";
import type { FileSystem } from "effect";
import type { HttpClient, HttpServer } from "effect/http";

import * as Copies from "../copies.ts";
import * as Hosts from "../hosts.ts";
import * as Machines from "../machines.ts";
import * as Sqlite from "../platform/sqlite.ts";
import type { ServerSettings } from "../settings.ts";
import * as Snapshots from "../snapshots.ts";
import type { CannotStart, Store } from "../store.ts";
import { routes } from "./routes.ts";

export const serverLayer = (
  config: ServerSettings,
  listen: Listener
): Layer.Layer<
  | HttpServer.HttpServer
  | Machines.Machines
  | Copies.Copies
  | Snapshots.Snapshots
  | Hosts.Hosts
  | Store,
  CannotStart | Internal | Invalid,
  HttpClient.HttpClient | FileSystem.FileSystem
> =>
  serve("control plane", listen, routes).pipe(
    Layer.provideMerge(Snapshots.layer(config)),
    Layer.provideMerge(Copies.layer(config)),
    Layer.provideMerge(Machines.layer(config)),
    Layer.provideMerge(Hosts.layer(config.hosts)),
    Layer.provideMerge(Sqlite.layer(config))
  );
