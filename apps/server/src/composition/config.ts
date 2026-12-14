import { ListenerFile, readListener } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import {
  describeFileError,
  describeIssues,
  HostId,
  Invalid,
  readAuthorizedKeys,
  readToken,
  Client,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Path, Schema } from "effect";

import {
  defaultFailedRowsLast,
  defaultHookTimeoutSeconds,
  defaultRecheck,
} from "../settings.ts";
import type { ServerSettings } from "../settings.ts";

const member = { id: HostId, draining: Schema.optionalKey(Schema.Boolean) };

const ServerConfigFile = Schema.Struct({
  listen: ListenerFile,
  stateDir: Schema.String,
  authorizedKeys: Schema.String,
  hookTimeout: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  hosts: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...member, socket: Schema.NonEmptyString }),
      Schema.Struct({
        ...member,
        url: Client.HttpsUrl,
        token: Schema.NonEmptyString,
      }),
    ])
  ).check(
    Schema.makeFilter((hosts) => {
      const ids = hosts.map(({ id }) => id);
      const repeated = ids.find((id, at) => ids.indexOf(id) !== at);

      return repeated === undefined || `host ${repeated} is listed twice`;
    })
  ),
});

const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerConfigFile)
);

export interface ServerConfig extends ServerSettings {
  readonly listen: Listener;
}

export const loadConfig = (
  file: string
): Effect.Effect<ServerConfig, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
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
      listen: yield* readListener(decoded.listen, relative),
      stateDir: relative(decoded.stateDir),
      hosts: yield* Effect.forEach(decoded.hosts, (host) =>
        Effect.gen(function* () {
          const fields = { id: host.id, draining: host.draining === true };

          return "socket" in host
            ? { ...fields, socket: relative(host.socket) }
            : {
                ...fields,
                url: host.url,
                token: yield* readToken(relative(host.token), "host"),
              };
        })
      ),
      recheck: defaultRecheck,
      failedRowsLast: defaultFailedRowsLast,
      authorizedKeys: yield* readAuthorizedKeys(
        relative(decoded.authorizedKeys)
      ),
      hookTimeoutSeconds: decoded.hookTimeout ?? defaultHookTimeoutSeconds,
    };
  });
