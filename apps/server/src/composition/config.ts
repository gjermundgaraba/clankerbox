import { ListenerFile, readListener, readTls } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import {
  describeFileError,
  describeIssues,
  Invalid,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Path, Schema } from "effect";

import {
  defaultFailedRowsLast,
  defaultRecheck,
  Publishing,
} from "../settings.ts";
import type { ServerSettings } from "../settings.ts";

const ServerConfigFile = Schema.Struct({
  listen: ListenerFile,
  publish: Schema.optionalKey(Publishing),
  idleStopSeconds: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000 })
    )
  ),
  stateDir: Schema.String,
}).check(
  Schema.makeFilter(({ listen, publish }) => {
    const tcp = publish?.tcp;

    if (!tcp) {
      return true;
    }

    return (
      ![publish.http, listen].some(
        (other) =>
          other !== undefined &&
          "port" in other &&
          other.address === tcp.address &&
          other.port >= tcp.firstPort &&
          other.port <= tcp.lastPort
      ) || "reserve the TCP range separately from management and HTTPS"
    );
  })
);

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

  const publishing = Effect.gen(function* () {
    const { publish } = decoded;

    if (!publish?.http) {
      return publish;
    }

    return {
      ...publish,
      http: { ...publish.http, ...(yield* readTls(publish.http, relative)) },
    };
  });

  return {
    publishing,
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
    const { publishing, ...config } = yield* readConfig(file);
    const publish = yield* publishing;

    return {
      ...config,
      listen: yield* config.listen,
      ...(publish === undefined ? {} : { publish }),
    };
  });
