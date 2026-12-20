import { connect } from "node:http2";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { duplexPair } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  Cause,
  Data,
  Deferred,
  Effect,
  Fiber,
  Latch,
  Predicate,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { Scope } from "effect";
import type { Socket } from "effect/socket";

import { Invalid } from "./errors.ts";
import type { reserve, reserveCommand } from "./holds.ts";
import { Port } from "./resources.ts";
import { attach, pump } from "./session-http.ts";

const streams = 16;
export const bulkStreams = streams - 1;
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

export class OperationFailed extends Data.TaggedError("OperationFailed")<
  Identity & { readonly detail?: string }
> {}

export class InputBusy extends Data.TaggedError("InputBusy")<Identity> {}

export class InputClosed extends Data.TaggedError("InputClosed")<Identity> {}

const streamEnded = Symbol("streamEnded");

type Failure =
  | OperationInterrupted
  | OperationCancelled
  | OperationRefused
  | OperationFailed;

/**
 * Read output while writing: a full output window can stall input. A result
 * confirms the guest's outcome, not that the caller has consumed the bytes.
 * Cancellation abandons unread output and does not confirm process exit.
 */
export interface Operation {
  readonly [streamEnded]: Effect.Effect<void>;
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

/**
 * Ending input still allows reading and vice versa. Await result after both
 * ends for a clean close, not confirmation the peer acted on the bytes.
 */
export type TcpConnection = Omit<Operation, "accepted" | typeof streamEnded>;

type AdmissionError = SessionClosed | SessionBusy | InvalidOperation;

export const holds = Symbol("holds");

/** A stream holds a slot until its output is drained or its scope closes. */
export interface Session {
  readonly [holds]: {
    readonly viewer: ReturnType<typeof reserve>;
    readonly command: ReturnType<typeof reserveCommand>;
  };
  readonly closed: Effect.Effect<void>;
  /** Dial a TCP port on the guest's IPv4 loopback. */
  readonly connect: (
    port: number
  ) => Effect.Effect<TcpConnection, AdmissionError | Failure, Scope.Scope>;
  /** Raw operations do not infer attachment holds. Hold the machine explicitly. */
  readonly open: (
    kind: string,
    traffic?: "bulk" | "interactive"
  ) => Effect.Effect<Operation, AdmissionError, Scope.Scope>;
}

export const exchange = Effect.fnUntraced(function* <E>(
  op: Operation,
  request: Uint8Array,
  refusal: (detail: string | undefined) => E | undefined
) {
  const interrupted = () =>
    new OperationInterrupted({ id: op.id, outcome: "unknown" });

  const failure = (error: Effect.Error<Operation["end"]>) => {
    if (error._tag === "OperationFailed") {
      return refusal(error.detail) ?? interrupted();
    }

    return error._tag === "InputClosed" ? interrupted() : error;
  };

  const write = (bytes: Uint8Array) =>
    Effect.mapError(op.write(bytes), failure);

  yield* Effect.mapError(op.accepted, failure);
  yield* write(request);

  return {
    id: op.id,
    cancel: op.cancel,
    ended: op[streamEnded],
    write,
    end: op.end.pipe(
      Effect.catchTag("InputClosed", () => Effect.void),
      Effect.mapError(failure)
    ),
    output: Stream.mapError(op.output, failure),
    interrupted,
  };
});

const operation = Effect.fnUntraced(function* (
  stream: ClientHttp2Stream,
  id: number,
  tcp: boolean,
  release: () => void
): Effect.fn.Return<Operation, never, Scope.Scope> {
  let request: ClientHttp2Stream | undefined = stream;
  const ended = yield* Latch.make();
  const drained = yield* Deferred.make<undefined>();
  const accepted = yield* Deferred.make<undefined, Failure>();
  const outcome = yield* Deferred.make<undefined, Failure>();
  const result = Deferred.await(outcome);
  const readable = yield* Latch.make();

  let abandoned = false;

  const finish = () => {
    const source = request;

    if (source) {
      request = undefined;
      abandoned = source.readableLength > 0;
      release();
      Deferred.doneUnsafe(drained, Effect.undefined);
    }
  };

  const settle = (answer: Effect.Effect<undefined, Failure>) => {
    if (request?.readableLength === 0) {
      finish();
    }

    ended.openUnsafe();
    Deferred.doneUnsafe(outcome, answer);
    Deferred.doneUnsafe(accepted, answer);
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

  const wake = () => {
    readable.openUnsafe();
  };

  request.on("error", lost);
  request.once("aborted", () => {
    ended.openUnsafe();
  });
  request.once("end", tcp ? wake : lost);
  request.once("close", () => {
    if (
      tcp &&
      request?.rstCode === 0 &&
      !request.aborted &&
      request.readableEnded &&
      request.writableFinished
    ) {
      settle(Effect.undefined);
    } else {
      lost();
    }
  });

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
    if (tcp) {
      lost();

      return;
    }

    const answer = headers["x-outcome"];

    if (answer === "ok" && Deferred.isDoneUnsafe(accepted)) {
      settle(Effect.undefined);
    } else if (answer === "failed") {
      const detail = headers["x-reason"];
      settle(
        new OperationFailed({
          id,
          ...(Predicate.isString(detail) ? { detail } : {}),
        })
      );
    } else {
      lost();
    }
  });

  const cancel = Effect.sync(() => {
    finish();
    settle(new OperationCancelled({ id }));
  });

  yield* Effect.forkScoped(
    Effect.onInterrupt(Deferred.await(drained), () => cancel),
    {
      startImmediately: true,
    }
  );

  const output = Stream.fromEffectRepeat(
    Effect.gen(function* () {
      while (true) {
        const source = request;

        readable.closeUnsafe();
        const bytes: unknown = source?.read();

        if (bytes instanceof Uint8Array) {
          if (source?.readableLength === 0 && Deferred.isDoneUnsafe(outcome)) {
            finish();
          }

          return bytes;
        }

        if (!source || Deferred.isDoneUnsafe(outcome)) {
          yield* result;

          if (abandoned) {
            return yield* new OperationCancelled({ id });
          }

          return yield* Cause.done();
        }

        if (tcp && source.readableEnded) {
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
    Effect.onInterrupt(() =>
      Deferred.isDoneUnsafe(outcome) ? Effect.void : cancel
    ),
    writer.withPermitsIfAvailable(1),
    Effect.flatMap((option) =>
      Effect.fromOption(option, () => new InputBusy({ id }))
    )
  );

  return {
    id,
    [streamEnded]: ended.await,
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

const validPort = Schema.is(Port);

const ping = (client: ClientHttp2Session) =>
  Effect.callback<undefined, SessionClosed>((resume) => {
    if (client.destroyed || client.closed) {
      resume(new SessionClosed());

      return;
    }

    client.ping((error) => {
      resume(error ? new SessionClosed() : Effect.undefined);
    });
  }).pipe(Effect.timeout(deadline));

type Operations = Pick<Session, "open" | "connect"> & {
  readonly flush: Effect.Effect<void>;
};

const operations = (client: ClientHttp2Session): Operations => {
  let active = 0;
  let bulk = 0;

  let completed = false;

  const markComplete = Effect.sync(() => {
    completed = true;
  });

  const start = Effect.fnUntraced(function* (
    target: string | number,
    traffic: "bulk" | "interactive"
  ) {
    if (client.closed || client.destroyed) {
      return yield* new SessionClosed();
    }

    if (
      active >= streams ||
      (traffic === "bulk" && bulk >= bulkStreams) ||
      (client.state.outboundQueueSize ?? 0) >= streams * 2
    ) {
      return yield* new SessionBusy();
    }

    const tcp = Predicate.isNumber(target);

    const headers = tcp
      ? { ":method": "CONNECT", ":authority": `127.0.0.1:${target}` }
      : { ":method": "POST", ":path": `/${target}` };

    const { request, controller } = yield* Effect.try({
      try: () => {
        const abort = new AbortController();

        return {
          request: client.request(headers, { signal: abort.signal }),
          controller: abort,
        };
      },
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

    return yield* operation(request, request.id, tcp, () => {
      controller.abort();
      active -= 1;

      if (traffic === "bulk") {
        bulk -= 1;
      }
    });
  }, Effect.uninterruptible);

  return {
    flush: Effect.suspend(() =>
      completed ? Effect.ignore(ping(client)) : Effect.void
    ),
    open: (kind, traffic = "bulk") =>
      validKind(kind) ? start(kind, traffic) : new InvalidOperation(),
    connect: (port) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!validPort(port)) {
            return yield* new InvalidOperation();
          }

          const tcp = yield* start(port, "bulk");
          yield* restore(tcp.accepted).pipe(Effect.onError(() => tcp.cancel));

          return {
            ...tcp,
            result: Effect.andThen(tcp.result, markComplete),
          };
        })
      ),
  };
};

const heartbeat = (client: ClientHttp2Session) =>
  Effect.forever(Effect.andThen(Effect.sleep(deadline), ping(client)));

const runSession = Effect.fnUntraced(function* <E>(
  open: Effect.Effect<Socket.Socket, E, Scope.Scope>,
  ready: Deferred.Deferred<Operations, E | SessionClosed>
) {
  const socket = yield* open.pipe(
    Effect.onError((cause) => Deferred.failCause(ready, cause))
  );

  const upstream = yield* attach(socket);
  const stop = yield* Deferred.make<undefined>();
  const [tunnel, peer] = duplexPair({ highWaterMark: chunk });

  const relay = yield* NodeSocket.fromDuplex(Effect.succeed(peer), {
    chunkSize: 1,
    disableReconnects: true,
  });

  const downstream = yield* attach(relay);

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
      client.destroy(new SessionClosed());
      tunnel.destroy();
      peer.destroy();
    })
  );
  yield* Effect.raceAllFirst([
    pump(upstream, downstream),
    pump(downstream, upstream),
    Deferred.await(stop),
    Deferred.await(ready).pipe(
      Effect.timeout(deadline),
      Effect.andThen(heartbeat(client))
    ),
  ]);
}, Effect.scoped);

const unavailable = Effect.fail(
  new Invalid({ message: "holds require a control plane session" })
);

export const session = Effect.fnUntraced(function* <E>(
  open: Effect.Effect<Socket.Socket, E, Scope.Scope>,
  usage?: Session[typeof holds] | "published"
): Effect.fn.Return<Session, E | SessionClosed, Scope.Scope> {
  const ready = yield* Deferred.make<Operations, E | SessionClosed>();

  const worker = yield* runSession(open, ready).pipe(
    Effect.ensuring(Deferred.fail(ready, new SessionClosed())),
    Effect.forkScoped
  );

  const { flush, ...link } = yield* Deferred.await(ready).pipe(
    Effect.onError(() => Fiber.interrupt(worker))
  );

  if (usage === "published") {
    yield* Effect.addFinalizer(() => flush);
  }

  return {
    ...link,
    [holds]:
      usage === "published" || usage === undefined
        ? { viewer: unavailable, command: unavailable }
        : usage,
    closed: Effect.asVoid(Fiber.await(worker)),
  };
});
