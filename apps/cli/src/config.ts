import {
  describeFileError,
  describeIssues,
  Invalid,
  Client,
} from "@gjermundgaraba/clankerbox-sdk";
import { Config, Effect, FileSystem, Option, Path, Schema } from "effect";

import { syncSshConfig } from "./ssh-config.ts";

const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Client.ConnectionFile)
);

export interface LoadedConfig {
  readonly file: string;
  readonly connection: Client.Connection;
  readonly sshWarning: string | undefined;
}

const defaultPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const xdg = yield* Config.option(Config.String("XDG_CONFIG_HOME"));

  const base = yield* Option.match(xdg, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.map(Config.String("HOME"), (home) => path.join(home, ".config")),
  });

  return path.join(base, "clankerbox", "config.json");
}).pipe(
  Effect.mapError(
    () =>
      new Invalid({
        message:
          "no client config: pass --config PATH, or set XDG_CONFIG_HOME or HOME",
      })
  )
);

export const loadConfig = (
  flag: Option.Option<string>
): Effect.Effect<LoadedConfig, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const file = path.resolve(
      Option.isSome(flag) ? flag.value : yield* defaultPath
    );

    const text = yield* fs.readFileString(file).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `couldn't read client config ${file}: ${describeFileError(error)}`,
            file,
          })
      )
    );

    const config = yield* decodeConfig(text, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `client config ${file}: ${describeIssues(error)}`,
            file,
          })
      )
    );

    const relative = (given: string) => path.resolve(path.dirname(file), given);

    const connection = yield* Client.readConnection(config, relative, "caller");

    const sshWarning = Option.isNone(flag) ? yield* syncSshConfig : undefined;

    return { file, connection, sshWarning };
  });
