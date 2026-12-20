import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { connectHost } from "@clankerbox/serving";
import { Effect, Layer, Predicate } from "effect";
import type { FileSystem, Path, Redacted } from "effect";

import * as Operations from "../operations.ts";
import { CannotStart } from "../runtime.ts";
import type { Runtime } from "../runtime.ts";
import type { ControlPlane, HostSettings } from "../settings.ts";
import { controlDir } from "./identity.ts";
import { routes } from "./routes.ts";

const sqliteBusy = 5;

const lockState = Effect.fnUntraced(function* (stateDir: string) {
  const failed = (cause: unknown) =>
    new CannotStart({
      message:
        Predicate.hasProperty(cause, "errcode") && cause.errcode === sqliteBusy
          ? `another host process holds state dir ${stateDir}`
          : `cannot lock host state at ${stateDir}: ${String(cause)}`,
    });

  const lock = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const dir = controlDir(stateDir);
        mkdirSync(dir, { recursive: true, mode: 0o700 });

        return new DatabaseSync(path.join(dir, "host.lock"), {
          timeout: 0,
        });
      },
      catch: failed,
    }),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  );

  yield* Effect.try({
    try: () => {
      lock.exec("BEGIN EXCLUSIVE");
    },
    catch: failed,
  });
});

export const hostLayer = <E, R>(
  config: HostSettings,
  runtime: Layer.Layer<Runtime, E, R>,
  destination: ControlPlane,
  token: Redacted.Redacted
): Layer.Layer<
  Operations.Operations | Runtime,
  CannotStart | E,
  R | FileSystem.FileSystem | Path.Path
> =>
  connectHost(config.id, destination, token, routes(config)).pipe(
    Layer.provideMerge(Operations.layer(config)),
    Layer.provideMerge(runtime),
    Layer.provide(Layer.effectDiscard(lockState(config.stateDir)))
  );
