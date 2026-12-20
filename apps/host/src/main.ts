#!/usr/bin/env node
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { version } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";

import { loadConfig } from "./composition/config.ts";
import type { HostConfig } from "./composition/config.ts";
import { enroll } from "./composition/enroll.ts";
import { hostLayer } from "./composition/host.ts";
import { identity } from "./composition/identity.ts";
import { runtimeLayer } from "./composition/runtimes.ts";

const fail = (error: Error) => Effect.die(error.message);

const run = Effect.fnUntraced(function* (config: HostConfig) {
  const token = yield* identity(config);

  return yield* Layer.launch(
    hostLayer(
      config,
      runtimeLayer(config.runtime, config),
      config.controlPlane,
      token
    )
  );
}, Effect.catch(fail));

const host = Command.make(
  "clankerbox-host",
  {
    config: Flag.String("config").pipe(
      Flag.withDescription(
        "The host config file: its ID, runtime, control plane, state dir and bases."
      )
    ),
  },
  ({ config }) =>
    loadConfig(config).pipe(Effect.catch(fail), Effect.flatMap(run))
).pipe(
  Command.withDescription(
    "Connect an enrolled clankerbox host to the control plane."
  ),
  Command.withSubcommands([enroll(run)])
);

NodeRuntime.runMain(
  Command.run(host, { version }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerNodeHttp)
    )
  )
);
