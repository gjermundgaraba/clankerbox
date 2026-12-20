#!/usr/bin/env node
import { createServer } from "node:net";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { bridge } from "@gjermundgaraba/clankerbox-sdk/forward";
import { http } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  Console,
  Effect,
  FiberSet,
  Layer,
  Match,
  PlatformError,
  Predicate,
} from "effect";

import { main } from "./clankerbox.ts";
import { LocalProcess } from "./command.ts";
import { Forward } from "./forward.ts";

// Why: NodeRuntime can exit nonzero before writes below Stdio's high water mark flush.
const write: LocalProcess["Service"]["write"] = (method, chunk) =>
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

const listen: Forward["Service"] = Effect.fnUntraced(
  function* (link, guest, local) {
    const run = yield* FiberSet.makeRuntime<never, unknown, never>();
    const host = "127.0.0.1";

    const server = createServer({ allowHalfOpen: true }, (socket) => {
      run(
        bridge(socket, Effect.succeed(link), guest).pipe(
          Effect.catch((error) => {
            const reason = Match.value(error).pipe(
              Match.tag(
                "OperationRefused",
                ({ status }) => `guest connection refused (${status})`
              ),
              Match.tag("SessionBusy", () => "session full"),
              Match.orElse((failure) => failure.message || failure._tag)
            );

            return Console.error(`clankerbox: forward: ${reason}`);
          })
        )
      );
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();
      })
    );
    yield* Effect.callback<undefined, Invalid>((resume) => {
      server.on("error", (error) => {
        resume(new Invalid({ message: error.message }));
      });
      server.listen(local, host, () => {
        resume(Effect.undefined);
      });
    });

    const address = server.address();

    if (address === null || Predicate.isString(address)) {
      return yield* Effect.die("expected a bound TCP listener");
    }

    return { host, port: address.port };
  }
);

NodeRuntime.runMain(
  main.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        http,
        Layer.succeed(Forward, listen),
        Layer.succeed(LocalProcess, { env: process.env, write })
      )
    )
  )
);
