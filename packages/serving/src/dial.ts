import { request as local } from "node:http";
import type { Server } from "node:http";
import { request as secure } from "node:https";
import type { Duplex } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import type { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import { checkSocket } from "@gjermundgaraba/clankerbox-sdk/node";
import type { Scope } from "effect";
import { Clock, Effect, Random, Redacted } from "effect";

import {
  deadline,
  memberHeader,
  path,
  protocol,
  runLink,
  upgraded,
} from "./link.ts";

export type Destination =
  | { readonly url: string }
  | { readonly socket: string };

const destinationOf = (
  destination: Destination
): Effect.Effect<URL | { socketPath: string; path: string }, Invalid> =>
  "socket" in destination
    ? Effect.map(checkSocket(destination.socket), (socket) => ({
        socketPath: socket.path,
        path,
      }))
    : Effect.sync(() => {
        const url = new URL(destination.url);
        url.pathname = url.pathname.replace(/\/$/u, "") + path;

        return url;
      });

const dial = (destination: Destination, id: string, token: Redacted.Redacted) =>
  Effect.gen(function* () {
    const target = yield* destinationOf(destination).pipe(
      Effect.mapError(() => "private socket check failed")
    );

    return yield* Effect.callback<Duplex, string>((resume) => {
      const headers = {
        authorization: `Bearer ${Redacted.value(token)}`,
        connection: "Upgrade",
        upgrade: protocol,
        [memberHeader]: id,
        [versionHeader]: version,
      };

      const request =
        target instanceof URL
          ? secure(target, { agent: false, headers, rejectUnauthorized: true })
          : local({ ...target, headers, agent: false });

      request.on("error", (error: NodeJS.ErrnoException) => {
        resume(
          Effect.fail(
            /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/u.test(error.code ?? "")
              ? "TLS verification failed"
              : "connection failed"
          )
        );
      });
      request.once("response", (response) => {
        response.destroy();

        switch (response.statusCode ?? 0) {
          case 401: {
            resume(Effect.fail("waiting for authorization"));
            break;
          }

          case 409: {
            resume(Effect.fail("another connection is active"));
            break;
          }

          default: {
            resume(
              Effect.fail("check the server release and upgrade protocol")
            );
          }
        }
      });
      request.once("upgrade", (response, stream, head) => {
        stream.on("error", () => undefined);

        if (response.statusCode !== 101 || !upgraded(response.headers)) {
          stream.destroy();
          resume(Effect.fail("unexpected upgrade protocol"));

          return;
        }

        if (head.length > 0) {
          stream.unshift(head);
        }

        resume(Effect.succeed(stream));
      });
      request.end();

      return Effect.sync(() => {
        request.destroy();
      });
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () => Effect.fail("connection timed out"),
    })
  );

export const reconnect = Effect.fnUntraced(function* (
  id: string,
  destination: Destination,
  token: Redacted.Redacted,
  server: (scope: Scope.Scope) => Effect.Effect<Server>
) {
  let last = "";
  let delay = 250;

  const log = (state: string) =>
    Effect.suspend(() => {
      if (last === state) {
        return Effect.void;
      }

      last = state;

      return Effect.logInfo(`host ${id}: ${state}`);
    });

  const attempt = Effect.gen(function* () {
    const stream = yield* Effect.acquireRelease(
      dial(destination, id, token),
      (socket) =>
        Effect.sync(() => {
          socket.destroy();
        }),
      { interruptible: true }
    );

    const socket = yield* NodeSocket.fromDuplex(Effect.succeed(stream), {
      chunkSize: 1,
      disableReconnects: true,
    });

    const begin = yield* Clock.currentTimeMillis;
    yield* Effect.ignore(
      runLink(socket, yield* server(yield* Effect.scope), log("connected"))
    );

    if ((yield* Clock.currentTimeMillis) - begin >= 20_000) {
      delay = 250;
    }

    return "disconnected";
  }).pipe(Effect.scoped, Effect.catch(Effect.succeed));

  return yield* Effect.forever(
    Effect.gen(function* () {
      yield* log(`${yield* attempt}; retrying`);
      yield* Effect.sleep(
        Math.floor(
          yield* Random.nextBetween(delay, Math.min(10_000, delay * 2))
        )
      );
      delay = Math.min(5000, delay * 2);
    })
  );
});
