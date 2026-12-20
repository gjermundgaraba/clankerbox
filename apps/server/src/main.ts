#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { version } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";

import { loadConfig } from "./composition/config.ts";
import { host } from "./composition/host.ts";
import { serverLayer } from "./composition/server.ts";
import { token } from "./composition/token.ts";

const server = Command.make(
  "clankerbox-server",
  {
    config: Flag.String("config").pipe(
      Flag.withDescription(
        "The control plane's config file: its listener and state directory."
      )
    ),
  },
  ({ config }) =>
    loadConfig(config).pipe(
      Effect.flatMap((settings) =>
        Layer.launch(serverLayer(settings, settings.listen))
      ),
      Effect.catch((error) => Effect.die(error.message))
    )
).pipe(
  Command.withDescription(
    "Run the clankerbox control plane, until it is stopped."
  ),
  Command.withSubcommands([host, token])
);

NodeRuntime.runMain(
  Command.run(server, { version }).pipe(Effect.provide(NodeServices.layer))
);
