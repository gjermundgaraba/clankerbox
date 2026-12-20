import { lstatSync, mkdirSync, statSync } from "node:fs";

import {
  editPrivate,
  hashToken,
  mintToken,
  readPrivate,
} from "@clankerbox/serving/callers";
import { HostId, Invalid, secretKind } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Redacted, Schema } from "effect";

import type { HostConfig } from "./config.ts";

type Settings = Pick<HostConfig, "id" | "stateDir" | "controlPlane"> & {
  readonly runtime: Pick<HostConfig["runtime"], "name">;
};

const name = "identity";
export const controlDir = (stateDir: string) => `${stateDir}/control`;

const directory = ({ stateDir, runtime }: Settings, join = false) =>
  Effect.try({
    try: () => {
      if (join) {
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      }

      const parent = statSync(stateDir);

      // smolvm grants its VMM uid traversal up the data path:
      // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/process.rs#L2083-L2105
      const forbidden = runtime.name === "smolvm" ? 0o076 : 0o077;

      if (
        parent.uid !== process.geteuid?.() ||
        (parent.mode & forbidden) !== 0
      ) {
        throw new Error(`expected host-owned private state at ${stateDir}`);
      }

      const dir = controlDir(stateDir);

      if (join) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }

      if (!lstatSync(dir).isDirectory()) {
        throw new Error(`expected a directory at ${dir}`);
      }

      return dir;
    },
    catch: (cause) =>
      new Invalid({
        file: stateDir,
        message: `Cannot open host state: ${String(cause)}. Restore the original state or use join for a new host`,
      }),
  });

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
    const file = `${controlDir(config.stateDir)}/${name}`;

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
  Effect.gen(function* () {
    const dir = yield* directory(config);

    return yield* pinned(config, yield* readPrivate(dir, name));
  });

export const enroll = Effect.fnUntraced(function* (config: Settings) {
  const dir = yield* directory(config, true);

  const verifier = yield* editPrivate(dir, name, (current) =>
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
