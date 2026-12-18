import { connect, constants } from "node:http2";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { duplexPair } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  Cause,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  Schema,
  Semaphore,
  Scope,
  Stream,
} from "effect";
import { Socket } from "effect/socket";

const streams = 16;
const chunk = 16 * 1024;
const deadline = "10 seconds";

export class SessionBusy extends Data.TaggedError("SessionBusy") {}

export class SessionClosed extends Data.TaggedError("SessionClosed") {}

export class InvalidOperation extends Data.TaggedError("InvalidOperation") {}

interface Identity {
  readonly id: number;
}

export class OperationInterrupted extends Data.TaggedError(
  "OperationInterrupted"
)<Identity & { readonly outcome: "unknown"; readonly resetCode?: number }> {}

export class OperationCancelled extends Data.TaggedError(
  "OperationCancelled"
)<Identity> {}

export class OperationRefused extends Data.TaggedError("OperationRefused")<
  Identity & { readonly status: number }
> {}

export class OperationFailed extends Data.TaggedError(
  "OperationFailed"
)<Identity> {}

export class InputBusy extends Data.TaggedError("InputBusy")<Identity> {}

export class InputClosed extends Data.TaggedError("InputClosed")<Identity> {}

type Failure =
  | OperationInterrupted
  | OperationCancelled
  | OperationRefused
  | OperationFailed;

export interface Operation {
  readonly id: number;
  readonly accepted: Effect.Effect<void, Failure>;
  readonly write: (
    bytes: Uint8Array
  ) => Effect.Effect<void, Failure | InputClosed | InputBusy>;
  readonly end: Effect.Effect<void, Failure | InputClosed | InputBusy>;
  readonly cancel: Effect.Effect<void>;
  readonly output: Stream.Stream<Uint8Array, Failure>;
  readonly result: Effect.Effect<void, Failure>;
}

export interface Session {
  readonly open: (
    kind: string,
    traffic?: "bulk" | "interactive"
  ) => Effect.Effect<
    Operation,
    SessionClosed | SessionBusy | InvalidOperation,
    Scope.Scope
  >;
}

const operation = Effect.fnUntraced(function* (
  stream: ClientHttp2Stream,
  id: number,
  release: () => void
): Effect.fn.Return<Operation, never, Scope.Scope> {
  let request: ClientHttp2Stream | undefined = stream;
  const scope = yield* Scope.fork(yield* Effect.scope);
  const cancel = Scope.close(scope, Exit.void);
  const accepted = yield* Deferred.make<undefined, Failure>();
  const outcome = yield* Deferred.make<undefined, Failure>();
  const result = Deferred.await(outcome);
  const readable = yield* Latch.make();

  const settle = (answer: Effect.Effect<undefined, Failure>) => {
    Deferred.doneUnsafe(accepted, answer);
    Deferred.doneUnsafe(outcome, answer);
    readable.openUnsafe();
  };

  const lost = () => {
    settle(
      new OperationInterrupted({
        id,
        outcome: "unknown",
        ...(request && request.rstCode ? { resetCode: request.rstCode } : {}),
      })
    );
  };

  request.on("error", lost);
  request.once("close", lost);
  request.once("end", lost);

  const wake = () => {
    readable.openUnsafe();
  };

  request.once("response", (headers) => {
    const status = headers[":status"];

    if (status === 200) {
      Deferred.doneUnsafe(accepted, Effect.undefined);
    } else if (status === undefined) {
      lost();
    } else {
      settle(new OperationRefused({ id, status }));
    }
  });
  request.once("trailers", (headers) => {
    const answer = headers["x-outcome"];

    if (answer === "ok" && Deferred.isDoneUnsafe(accepted)) {
      settle(Effect.undefined);
    } else if (answer === "failed") {
      settle(new OperationFailed({ id }));
    } else {
      lost();
    }
  });
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      settle(new OperationCancelled({ id }));
      request?.close(constants.NGHTTP2_CANCEL);
      request?.destroy();
      request = undefined;
      release();
    })
  );

  const output = Stream.fromEffectRepeat(
    Effect.gen(function* () {
      while (true) {
        const source = request;

        if (!source) {
          return yield* Effect.andThen(result, new OperationCancelled({ id }));
        }

        readable.closeUnsafe();
        const bytes: unknown = source.read();

        if (bytes instanceof Uint8Array) {
          return bytes;
        }

        if (Deferred.isDoneUnsafe(outcome)) {
          yield* Effect.ensuring(result, cancel);

          return yield* Cause.done();
        }

        source.once("readable", wake);
        yield* Effect.ensuring(
          readable.await,
          Effect.sync(() => {
            source.off("readable", wake);
          })
        );
      }
    })
  );

  const closed = Effect.andThen(result, new InputClosed({ id }));

  const send = (bytes?: Uint8Array) =>
    Effect.callback<undefined, Failure | InputClosed>((resume) => {
      if (
        !request ||
        Deferred.isDoneUnsafe(outcome) ||
        request.destroyed ||
        request.closed
      ) {
        resume(closed);

        return;
      }

      if (request.writableEnded) {
        resume(new InputClosed({ id }));

        return;
      }

      const sent = (error?: Error | null) => {
        resume(
          error || !request || request.destroyed ? closed : Effect.undefined
        );
      };

      if (bytes) {
        request.write(bytes, sent);
      } else {
        request.end(sent);
      }
    });

  const writer = yield* Semaphore.make(1);

  const input = Effect.fnUntraced(
    function* (bytes?: Uint8Array) {
      if (bytes === undefined) {
        return yield* send();
      }

      for (let offset = 0; offset < bytes.length; offset += chunk) {
        yield* send(bytes.subarray(offset, offset + chunk));
      }
    },
    Effect.onInterrupt(() => cancel),
    writer.withPermitsIfAvailable(1),
    Effect.flatMap((option) =>
      Effect.fromOption(option, () => new InputBusy({ id }))
    )
  );

  return {
    id,
    accepted: Deferred.await(accepted),
    result,
    cancel,
    output,
    write: input,
    end: input(),
  };
});

const validKind = Schema.is(
  Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u))
);

const operations = (client: ClientHttp2Session): Session => {
  let active = 0;
  let bulk = 0;

  const open = Effect.fnUntraced(function* (
    kind: string,
    traffic: "bulk" | "interactive" = "bulk"
  ) {
    if (!validKind(kind)) {
      return yield* new InvalidOperation();
    }

    if (client.closed || client.destroyed) {
      return yield* new SessionClosed();
    }

    if (
      active >= streams ||
      (traffic === "bulk" && bulk >= streams - 1) ||
      (client.state.outboundQueueSize ?? 0) >= streams * 2
    ) {
      return yield* new SessionBusy();
    }

    const request = yield* Effect.try({
      try: () => client.request({ ":method": "POST", ":path": `/${kind}` }),
      catch: () => new SessionClosed(),
    });

    if (request.id === undefined) {
      request.destroy();

      return yield* new SessionClosed();
    }

    active += 1;

    if (traffic === "bulk") {
      bulk += 1;
    }

    return yield* operation(request, request.id, () => {
      active -= 1;

      if (traffic === "bulk") {
        bulk -= 1;
      }
    });
  }, Effect.uninterruptible);

  return { open };
};

const heartbeat = (client: ClientHttp2Session) =>
  Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(deadline);
      yield* Effect.callback<undefined, SessionClosed>((resume) => {
        if (client.destroyed || client.closed) {
          resume(new SessionClosed());

          return;
        }

        client.ping((error) => {
          resume(error ? new SessionClosed() : Effect.undefined);
        });
      }).pipe(Effect.timeout(deadline));
    })
  );

const runSession = Effect.fnUntraced(function* (
  socket: Socket.Socket,
  ready: Deferred.Deferred<Session, SessionClosed>
) {
  const { pull } = yield* socket.reader;
  const upstream = yield* socket.writer;
  yield* Effect.addFinalizer(() =>
    Effect.ignore(upstream.write(new Socket.CloseEvent()))
  );

  const stop = yield* Deferred.make<undefined>();
  const [tunnel, peer] = duplexPair({ highWaterMark: chunk });

  const relay = yield* NodeSocket.fromDuplex(Effect.succeed(peer), {
    chunkSize: 1,
    disableReconnects: true,
  });

  const reader = yield* relay.reader;
  const downstream = yield* relay.writer;

  const client = connect("http://guest.invalid", {
    createConnection: () => tunnel,
    maxHeaderListPairs: 16,
    maxReservedRemoteStreams: 0,
    settings: {
      enablePush: false,
      initialWindowSize: chunk * 2,
      maxConcurrentStreams: streams,
      maxHeaderListSize: 4096,
    },
  });

  const close = () => {
    Deferred.doneUnsafe(stop, Effect.undefined);
  };

  client.on("error", close);
  client.once("close", close);
  client.once("goaway", close);
  client.once("remoteSettings", () => {
    if (!client.destroyed) {
      client.setLocalWindowSize(streams * 65_535);
      Deferred.doneUnsafe(ready, Effect.succeed(operations(client)));
    }
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      client.destroy();
      tunnel.destroy();
      peer.destroy();
    })
  );
  yield* Effect.raceAllFirst([
    Effect.forever(Effect.flatMap(pull, downstream.writeAll)),
    Effect.forever(Effect.flatMap(reader.pull, upstream.writeAll)),
    Deferred.await(stop),
    heartbeat(client),
  ]);
}, Effect.scoped);

export const session = Effect.fnUntraced(function* (
  socket: Socket.Socket
): Effect.fn.Return<Session, SessionClosed, Scope.Scope> {
  const ready = yield* Deferred.make<Session, SessionClosed>();

  const worker = yield* runSession(socket, ready).pipe(
    Effect.ensuring(Deferred.fail(ready, new SessionClosed())),
    Effect.forkScoped
  );

  return yield* Deferred.await(ready).pipe(
    Effect.timeout(deadline),
    Effect.mapError(() => new SessionClosed()),
    Effect.onError(() => Fiber.interrupt(worker))
  );
});
