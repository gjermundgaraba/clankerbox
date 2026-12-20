import {
  editPrivate,
  hashToken,
  mintToken,
  readPrivate,
} from "@clankerbox/serving/callers";
import { HostId, Invalid, secretKind } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Redacted, Schema } from "effect";

import type { HostConfig } from "./config.ts";

type Settings = Pick<HostConfig, "id" | "stateDir" | "controlPlane"> & {
  readonly runtime: Pick<HostConfig["runtime"], "name">;
};

const name = "identity";

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: HostId,
      runtime: Schema.String,
      endpoint: Schema.String,
      token: Schema.String.check(
        Schema.makeFilter((token) => secretKind(token) === "host")
      ),
    })
  )
);

const binding = ({ id, runtime, controlPlane }: Settings) => ({
  id,
  runtime: runtime.name,
  endpoint: "url" in controlPlane ? controlPlane.url : controlPlane.socket,
});

const pinned = (config: Settings, text: string | undefined) =>
  Effect.gen(function* () {
    const file = `${config.stateDir}/${name}`;

    if (text === undefined) {
      return yield* new Invalid({
        file,
        message: `Missing ${file}: restore this host's state or use join for a new host`,
      });
    }

    const saved = yield* decode(text, { onExcessProperty: "error" }).pipe(
      Effect.mapError(
        () => new Invalid({ file, message: `Invalid host identity at ${file}` })
      )
    );

    const { id, runtime, endpoint } = binding(config);

    if (
      saved.id !== id ||
      saved.runtime !== runtime ||
      saved.endpoint !== endpoint
    ) {
      return yield* new Invalid({
        file,
        message: `The host ID, runtime and control plane must match ${file}`,
      });
    }

    return Redacted.make(saved.token);
  });

export const identity = (config: Settings) =>
  Effect.flatMap(readPrivate(config.stateDir, name), (text) =>
    pinned(config, text)
  );

export const enroll = Effect.fnUntraced(function* (config: Settings) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(config.stateDir, { recursive: true, mode: 0o700 })
    .pipe(
      Effect.mapError(
        () =>
          new Invalid({
            file: config.stateDir,
            message: `Cannot create host state at ${config.stateDir}`,
          })
      )
    );

  const verifier = yield* editPrivate(config.stateDir, name, (current) =>
    Effect.gen(function* () {
      if (current !== undefined) {
        const token = yield* pinned(config, current);

        return {
          value: Buffer.from(hashToken(Redacted.value(token))).toString("hex"),
        };
      }

      const { token, hash } = mintToken("host", config.id);

      return {
        value: Buffer.from(hash).toString("hex"),
        write: JSON.stringify({
          ...binding(config),
          token: Redacted.value(token),
        }),
      };
    })
  );

  return `clankerbox-server host approve ${config.id} ${verifier} --config server.json`;
});
