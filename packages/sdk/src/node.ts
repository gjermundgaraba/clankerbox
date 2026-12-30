import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Effect, Layer, Scope } from "effect";

import * as Client from "./client.ts";
import { Invalid, located } from "./errors.ts";
import { reserve, reserveCommand } from "./holds.ts";
import { openSession } from "./session-http.ts";
import { session as connected } from "./session.ts";

export { exec } from "./exec.ts";

export type { ExecOptions, ExecStatus } from "./exec.ts";

export { download, FileFailure, readFile, upload, writeFile } from "./files.ts";

export type { Operation, Session, TcpConnection } from "./session.ts";

export {
  attachTerminal,
  followTerminal,
  inspectTerminal,
  readTerminal,
  runCommand,
  runTerminal,
  sendTerminal,
  stopTerminal,
  TerminalFailure,
} from "./terminal.ts";

export type { Terminal } from "./terminal.ts";

/** Resolve an existing private directory owned by this user under trusted parents. */
export const privateDirectory = (directory: string) => {
  const owner = process.geteuid?.();
  const parent = realpathSync.native(directory);
  let dir = "/";

  for (const segment of parent.split("/")) {
    dir = path.join(dir, segment);
    const stat = lstatSync(dir);

    const trusted =
      (stat.uid === 0 || stat.uid === owner) &&
      ((stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0);

    if (!stat.isDirectory() || !trusted) {
      throw new Error(`untrusted directory: ${dir}`);
    }

    if (dir === parent && (stat.uid !== owner || (stat.mode & 0o077) !== 0)) {
      throw new Error(
        `requires a private directory owned by this account (mode 0700): ${dir}`
      );
    }
  }

  return parent;
};

/** Require a private directory and a filesystem path that fits both Darwin and Linux Unix sockets. */
export const checkSocket = (socket: string) =>
  Effect.try({
    try: () => {
      if (
        !path.isAbsolute(socket) ||
        socket.includes("\0") ||
        socket !== path.resolve(socket)
      ) {
        throw new Error("expected an absolute filesystem path");
      }

      const owner = process.geteuid?.();
      const parent = privateDirectory(path.dirname(socket));
      const resolved = path.join(parent, path.basename(socket));

      if (Buffer.byteLength(resolved) > 103) {
        throw new Error("expected a filesystem path of at most 103 bytes");
      }

      const existing = lstatSync(resolved, { throwIfNoEntry: false });

      if (existing && (!existing.isSocket() || existing.uid !== owner)) {
        throw new Error(
          "the path already exists and is not this account's socket"
        );
      }

      return { path: resolved, existing };
    },
    catch: (error) =>
      new Invalid({
        message: `socket ${socket}: ${String(error)}`,
        file: socket,
      }),
  });

const sockets = Layer.effect(
  Client.Sockets,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;

    return (socket: string) =>
      Effect.gen(function* () {
        const { path: socketPath } = yield* checkSocket(socket);

        const agent = yield* Scope.provide(
          NodeHttpClient.makeAgent({ socketPath }),
          scope
        );

        return yield* Effect.provideService(
          NodeHttpClient.makeNodeHttp,
          NodeHttpClient.HttpAgent,
          agent
        );
      });
  })
);

/** The Node transport for local sockets and HTTPS with Node's configured certificate trust. */
export const http = Layer.merge(NodeHttpClient.layerNodeHttp, sockets);

export const layer = (
  connection: Client.Connection,
  options?: Client.Options
): Layer.Layer<Client.Client, Invalid> =>
  Client.layer(connection, options).pipe(Layer.provide(http));

/**
 * Open one verified machine connection in this scope. The host may update the guest
 * before accepting the session. After an interruption, open a new session explicitly.
 * The SDK never replays work.
 */
export const session = Effect.fn("Client.session")(function* (
  connection: Client.Connection,
  id: string
) {
  const transport = yield* Layer.build(http);

  const client = yield* Effect.cached(
    Effect.provideContext(Client.make(connection), transport).pipe(
      Effect.mapError((error) => located(error, { action: "holdMachine", id }))
    )
  );

  return yield* connected(
    Effect.provideContext(openSession(connection, id), transport),
    {
      viewer: Effect.flatMap(client, (api) => reserve(api, id, true)),
      command: Effect.flatMap(client, (api) => reserveCommand(api, id)),
    }
  );
});

export { elapsedSinceNow } from "./holds.ts";
