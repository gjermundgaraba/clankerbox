import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";

import * as NodeSink from "@effect/platform-node/NodeSink";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { Cause, Deferred, Effect, Stream } from "effect";
import type { Scope } from "effect";

import { SessionClosed } from "./session.ts";
import type { Session, TcpConnection } from "./session.ts";

export { bulkStreams, session, SessionBusy } from "./session.ts";

export const abort = (socket: Socket) => {
  if (socket.destroyed) {
    return;
  }

  if (socket instanceof TLSSocket) {
    socket.destroy();
  } else {
    socket.resetAndDestroy();
  }
};

const ioError = (error: unknown) => new Cause.UnknownError(error);

const pump = Effect.fnUntraced(function* (
  socket: Socket,
  tcp: TcpConnection,
  valid: () => boolean
) {
  if (socket.destroyed || !valid()) {
    return yield* new SessionClosed();
  }

  const io = { evaluate: () => socket, onError: ioError };
  const input = NodeStream.fromReadable({ ...io, closeOnDone: false });
  const output = NodeSink.fromWritable({ ...io, endOnDone: false });

  const end = Effect.callback<undefined>((resume) => {
    socket.end(() => {
      resume(Effect.undefined);
    });
  });

  const send = (bytes: Uint8Array) =>
    valid() ? tcp.write(bytes) : Effect.interrupt;

  yield* Effect.all(
    [
      Effect.andThen(Stream.runForEach(input, send), tcp.end),
      Effect.andThen(Stream.run(tcp.output, output), end),
      tcp.result,
    ],
    { concurrency: "unbounded" }
  );
});

export const bridge = <E>(
  socket: Socket,
  acquire: Effect.Effect<Session, E, Scope.Scope>,
  guest: number,
  valid: () => boolean = () => true
) => {
  const failed = Deferred.makeUnsafe<
    never,
    Cause.UnknownError | SessionClosed
  >();

  socket.on("error", (error) => {
    Deferred.doneUnsafe(failed, ioError(error));
  });
  socket.once("close", () => {
    if (!socket.readableEnded || !socket.writableFinished) {
      Deferred.doneUnsafe(failed, new SessionClosed());
    }
  });

  const check = Effect.suspend(() =>
    socket.destroyed || !valid() ? new SessionClosed() : Effect.void
  );

  return Effect.gen(function* () {
    yield* check;
    const link = yield* acquire;
    yield* check;

    yield* link.connect(guest).pipe(
      Effect.flatMap((tcp) => pump(socket, tcp, valid)),
      Effect.raceFirst(Effect.andThen(link.closed, new SessionClosed()))
    );
  }).pipe(
    Effect.raceFirst(Deferred.await(failed)),
    Effect.onError(() =>
      Effect.sync(() => {
        abort(socket);
      })
    ),
    Effect.scoped
  );
};
