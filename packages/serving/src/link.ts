import type { Server } from "node:http";
import { connect, performServerHandshake } from "node:http2";
import type { Http2Session } from "node:http2";
import { duplexPair } from "node:stream";
import type { Duplex } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  attach,
  boundedWrites,
} from "@gjermundgaraba/clankerbox-sdk/session-http";
import { Deferred, Effect, Stream, Scheduler } from "effect";
import type { HttpClient } from "effect/http";
import type { Socket } from "effect/socket";

import { client, limit } from "./streams.ts";

export const protocol = "clankerbox-host";
export const path = "/connect";
export const memberHeader = "clankerbox-host";
export const deadline = "10 seconds";
const target = "host.invalid";
const chunk = 16 * 1024;

export const upgraded = (
  headers: Record<string, string | string[] | undefined>
) =>
  headers["upgrade"] === protocol &&
  !Array.isArray(headers["connection"]) &&
  headers["connection"]?.toLowerCase() === "upgrade" &&
  headers["content-length"] === undefined &&
  headers["transfer-encoding"] === undefined;

const heartbeat = (session: Http2Session) =>
  Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(deadline);
      yield* Effect.callback<undefined, "closed">((resume) => {
        if (session.closed || session.destroyed) {
          resume(Effect.fail("closed"));

          return;
        }

        session.ping((error) => {
          resume(error ? Effect.fail("closed") : Effect.undefined);
        });
      }).pipe(Effect.timeout(deadline));
    })
  );

type Pipe = Effect.Success<ReturnType<typeof attach>>;

const pump = (from: Pipe, to: Pipe, valid: () => boolean) =>
  Stream.fromPull(Effect.succeed(from.pull)).pipe(
    boundedWrites,
    Stream.runForEach(
      (part): Effect.Effect<void, Socket.SocketError | "expired"> =>
        Effect.suspend(
          (): Effect.Effect<void, Socket.SocketError | "expired"> =>
            valid() ? to.writer.write(part) : Effect.fail("expired" as const)
        ).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true))
    )
  );

const options = {
  maxHeaderListPairs: 16,
  settings: {
    initialWindowSize: chunk * 2,
    maxConcurrentStreams: limit,
    maxHeaderListSize: 4096,
  },
};

const handshake = (server: Server, tunnel: Duplex) => {
  const session = performServerHandshake(tunnel, options);
  session.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);

    if (headers[":method"] !== "CONNECT" || headers[":authority"] !== target) {
      stream.close();

      return;
    }

    stream.respond({ ":status": 200 });
    stream.setTimeout(10_000, () => {
      stream.destroy();
    });
    server.emit("connection", stream);
  });

  return session;
};

export interface Peer {
  readonly valid: () => boolean;
  readonly close: () => void;
  readonly ready: (
    client: HttpClient.HttpClient
  ) => Effect.Effect<void, "unavailable">;
  readonly revoked: Effect.Effect<void>;
}

const control = (peer: Peer, tunnel: Duplex) => {
  const session = connect(`http://${target}`, {
    ...options,
    settings: { ...options.settings, enablePush: false },
    maxReservedRemoteStreams: 0,
    createConnection: () => tunnel,
  });

  const ready = Effect.suspend(() =>
    peer.valid() && (session.remoteSettings.maxConcurrentStreams ?? 0) >= limit
      ? peer.ready(client(session, target, peer.valid))
      : Effect.fail("unavailable" as const)
  );

  return { session, ready };
};

export const runLink = Effect.fnUntraced(function* (
  socket: Socket.Socket,
  side: Peer | Server,
  connected: Effect.Effect<void> = Effect.undefined
) {
  const valid = "valid" in side ? side.valid : () => true;

  const outer = yield* Effect.gen(function* () {
    if (!valid()) {
      return yield* Effect.fail("expired" as const);
    }

    return yield* attach(socket);
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true));

  const [tunnel, peer] = duplexPair({ highWaterMark: chunk });

  const relay = yield* NodeSocket.fromDuplex(Effect.succeed(peer), {
    chunkSize: 1,
    disableReconnects: true,
  });

  const inner = yield* attach(relay);
  const closed = yield* Deferred.make<undefined>();
  const settings = yield* Deferred.make<undefined>();

  const close = () => {
    if ("valid" in side) {
      side.close();
    }

    Deferred.doneUnsafe(closed, Effect.undefined);
  };

  const { session, ready } =
    "valid" in side
      ? control(side, tunnel)
      : { session: handshake(side, tunnel), ready: connected };

  session.on("error", close);
  session.once("close", close);
  session.once("goaway", close);
  session.once("remoteSettings", () => {
    if (!session.destroyed) {
      session.setLocalWindowSize(limit * chunk * 2);
      Deferred.doneUnsafe(settings, Effect.undefined);
    }
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      close();
      session.destroy();
      tunnel.destroy();
      peer.destroy();
    })
  );

  const setup = Deferred.await(settings).pipe(
    Effect.andThen(ready),
    Effect.timeout(deadline),
    Effect.andThen(heartbeat(session))
  );

  yield* Effect.raceAllFirst([
    pump(outer, inner, valid),
    pump(inner, outer, valid),
    setup,
    Deferred.await(closed),
    "revoked" in side ? side.revoked : Effect.never,
  ]);
}, Effect.scoped);
