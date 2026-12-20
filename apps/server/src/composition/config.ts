import { ListenerFile, readListener } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import {
  describeFileError,
  describeIssues,
  Invalid,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Path, Schema } from "effect";

import { defaultFailedRowsLast, defaultRecheck } from "../settings.ts";
import type { ServerSettings } from "../settings.ts";

const ServerConfigFile = Schema.Struct({
  listen: ListenerFile,
  idleStopSeconds: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000 })
    )
  ),
  stateDir: Schema.String,
});

const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerConfigFile)
);

export interface ServerConfig extends ServerSettings {
  readonly listen: Listener;
}

const readConfig = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(file);

  const text = yield* fs.readFileString(resolved).pipe(
    Effect.mapError(
      (error) =>
        new Invalid({
          message: `couldn't read server config ${resolved}: ${describeFileError(error)}`,
          file: resolved,
        })
    )
  );

  const decoded = yield* decodeConfig(text, {
    onExcessProperty: "error",
    errors: "all",
  }).pipe(
    Effect.mapError(
      (error) =>
        new Invalid({
          message: `server config ${resolved}: ${describeIssues(error)}`,
          file: resolved,
        })
    )
  );

  const relative = (given: string) =>
    path.resolve(path.dirname(resolved), given);

  return {
    stateDir: relative(decoded.stateDir),
    listen: readListener(decoded.listen, relative),
    idleStopSeconds: decoded.idleStopSeconds,
    recheck: defaultRecheck,
    failedRowsLast: defaultFailedRowsLast,
  };
});

export const loadStateDir = (file: string) =>
  Effect.map(readConfig(file), ({ stateDir }) => stateDir);

export const loadConfig = (
  file: string
): Effect.Effect<ServerConfig, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const config = yield* readConfig(file);

    return { ...config, listen: yield* config.listen };
  });
