#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { sshAnswersWithin } from "@gjermundgaraba/clankerbox-sdk";
import { http } from "@gjermundgaraba/clankerbox-sdk/node";
import { Effect, Layer, PlatformError } from "effect";

import { main } from "./clankerbox.ts";
import { ExecProcess } from "./machines/exec.ts";
import { Dial } from "./ssh.ts";

// Why: NodeRuntime can exit nonzero before writes below Stdio's high water mark flush.
const write: ExecProcess["Service"]["write"] = (method, chunk) =>
  Effect.callback<undefined, PlatformError.PlatformError>((resume) => {
    const stream = process[method];

    stream.write(chunk, (cause) => {
      if (cause) {
        stream.once("error", () => undefined);
        resume(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "Stdio",
            method,
            cause,
          })
        );
      } else {
        resume(Effect.undefined);
      }
    });
  });

NodeRuntime.runMain(
  main.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        http,
        Layer.succeed(ExecProcess, { env: process.env, write }),
        Layer.succeed(Dial, {
          open: (host, port) =>
            NodeSocket.makeNet({ host, port, openTimeout: sshAnswersWithin }),
          firstBytesWithin: sshAnswersWithin,
        })
      )
    )
  )
);
