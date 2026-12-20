import {
  describeFileError,
  describeIssues,
  HostId,
  Invalid,
} from "@gjermundgaraba/clankerbox-sdk";
import { checkSocket } from "@gjermundgaraba/clankerbox-sdk/node";
import { Effect, FileSystem, Path, Schema } from "effect";

import { ControlPlane } from "../settings.ts";
import type { HostSettings } from "../settings.ts";
import { isRuntimeKey, runtimes, settingsOf } from "./runtimes.ts";
import type { ChosenRuntime, RuntimeKey } from "./runtimes.ts";

const HostConfigFile = Schema.Struct({
  id: HostId,
  controlPlane: ControlPlane,
  stateDir: Schema.String,
  bases: Schema.Record(Schema.String, Schema.String),
  runtime: Schema.Record(Schema.String, Schema.Unknown),
});

type HostConfigFile = typeof HostConfigFile.Type;

export interface HostConfig extends HostSettings {
  readonly controlPlane: ControlPlane;
  readonly runtime: ChosenRuntime;
}

const strictly = { onExcessProperty: "error", errors: "all" } as const;

const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(HostConfigFile)
);

const names = Object.keys(runtimes).join(", ");

const chosen = <K extends RuntimeKey>(
  name: K,
  settings: unknown
): Effect.Effect<ChosenRuntime<K>, Invalid> =>
  Schema.decodeUnknownEffect(settingsOf(name))(settings, strictly).pipe(
    Effect.map((decoded) => ({ name, settings: decoded })),
    Effect.mapError(
      (error) =>
        new Invalid({ message: `runtime.${name}: ${describeIssues(error)}` })
    )
  );

const chosenRuntime = (
  runtime: HostConfigFile["runtime"]
): Effect.Effect<ChosenRuntime, Invalid> => {
  const named = Object.entries(runtime);
  const [first] = named;

  if (first === undefined || named.length > 1) {
    return Effect.fail(
      new Invalid({
        message: `runtime: names exactly one runtime, one of ${names}, and this names ${named.length}`,
      })
    );
  }

  const [name, settings] = first;

  return isRuntimeKey(name)
    ? chosen(name, settings)
    : Effect.fail(
        new Invalid({
          message: `runtime: ${name} is no runtime this host drives, which are ${names}`,
        })
      );
};

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

const resolveFiles = (
  settings: ChosenRuntime["settings"],
  relative: (file: string) => string
): ChosenRuntime["settings"] => {
  if ("archives" in settings) {
    return {
      ...settings,
      archives: {
        ...settings.archives,
        accessKeyIdFile: relative(settings.archives.accessKeyIdFile),
        secretAccessKeyFile: relative(settings.archives.secretAccessKeyFile),
      },
    };
  }

  if ("apiKeyFile" in settings) {
    return { ...settings, apiKeyFile: relative(settings.apiKeyFile) };
  }

  return settings;
};

const resolveConfig = (
  decoded: HostConfigFile,
  directory: string
): Effect.Effect<HostConfig, Invalid, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const relative = (given: string) => path.resolve(directory, given);
    const runtime = yield* chosenRuntime(decoded.runtime);

    if (runtime.name === "boxd") {
      for (const [name, source] of Object.entries(decoded.bases)) {
        if (!isUuid(source)) {
          return yield* new Invalid({
            message: `bases.${name}: use the UUID of a stopped Boxd base`,
          });
        }
      }
    } else if (runtime.name !== "boat") {
      for (const [name, image] of Object.entries(decoded.bases)) {
        if (!/^\S+@sha256:[a-f0-9]{64}$/u.test(image)) {
          return yield* new Invalid({
            message: `bases.${name}: pin the image by its SHA-256 digest`,
          });
        }
      }
    }

    return {
      id: decoded.id,
      controlPlane:
        "socket" in decoded.controlPlane
          ? {
              socket: (yield* checkSocket(
                relative(decoded.controlPlane.socket)
              )).path,
            }
          : decoded.controlPlane,
      runtime: {
        name: runtime.name,
        settings: resolveFiles(runtime.settings, relative),
      },
      stateDir: relative(decoded.stateDir),
      bases: new Map(Object.entries(decoded.bases)),
    };
  });

export const loadConfig = (
  file: string
): Effect.Effect<HostConfig, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolved = path.resolve(file);

    const text = yield* fs.readFileString(resolved).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `couldn't read host config ${resolved}: ${describeFileError(error)}`,
            file: resolved,
          })
      )
    );

    const decoded = yield* decodeConfig(text, strictly).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `host config ${resolved}: ${describeIssues(error)}`,
            file: resolved,
          })
      )
    );

    return yield* resolveConfig(decoded, path.dirname(resolved)).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `host config ${resolved}: ${error.message}`,
            file: resolved,
          })
      )
    );
  });
