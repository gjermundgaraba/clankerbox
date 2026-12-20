import { serve } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import type { Internal, Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Layer } from "effect";
import type { FileSystem } from "effect";
import type { HttpServer } from "effect/http";

import { Authority } from "../authority.ts";
import * as Copies from "../copies.ts";
import * as Endpoints from "../endpoints.ts";
import * as Hosts from "../hosts.ts";
import * as Machines from "../machines.ts";
import * as Sqlite from "../platform/sqlite.ts";
import type { ServerSettings } from "../settings.ts";
import * as Snapshots from "../snapshots.ts";
import type { CannotStart, Store } from "../store.ts";
import { layer as authority } from "./authority.ts";
import { connections } from "./connections.ts";
import { listeners } from "./listeners.ts";
import { routes } from "./routes.ts";

export const serverLayer = (
  config: ServerSettings,
  listen: Listener
): Layer.Layer<
  | HttpServer.HttpServer
  | Machines.Machines
  | Endpoints.Endpoints
  | Copies.Copies
  | Snapshots.Snapshots
  | Hosts.Hosts
  | Store,
  CannotStart | Internal | Invalid,
  FileSystem.FileSystem
> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { hosts, join } = connections(yield* Authority);

      const publishing = config.publish ?? {};

      return serve(listen, routes, join).pipe(
        Layer.provideMerge(Endpoints.layer(publishing, listeners(publishing))),
        Layer.provideMerge(Snapshots.layer(config)),
        Layer.provideMerge(Copies.layer(config)),
        Layer.provideMerge(Machines.layer(config)),
        Layer.provideMerge(Layer.succeed(Hosts.Hosts, hosts))
      );
    })
  ).pipe(
    Layer.provide(authority(config.stateDir)),
    Layer.provideMerge(Sqlite.layer(config))
  );
