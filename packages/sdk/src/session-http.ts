import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Array,
  ByteSize,
  Duration,
  Effect,
  Option,
  Schema,
  SchemaAST,
  Stream,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpIncomingMessage,
} from "effect/http";
import { Socket } from "effect/socket";

import { readTimeout, replyTimeout } from "./api.ts";
import { settle, transport } from "./client.ts";
import type { Connection } from "./client.ts";
import {
  GuestUnavailable,
  Internal,
  Invalid,
  located,
  Missing,
  NotFound,
  NotMade,
  Unavailable,
  Unconfirmed,
  WrongState,
} from "./errors.ts";
import { Name } from "./ids.ts";

export { maxExecOptionsBytes } from "./guest-options.ts";

export const frameMetadata = (
  encoded: Option.Option<string>,
  limit: number
) => {
  if (Option.isNone(encoded) || encoded.value.length > limit) {
    return;
  }

  const bytes = new TextEncoder().encode(encoded.value);

  if (bytes.length > limit) {
    return;
  }

  const frame = new Uint8Array(4 + bytes.length);
  new DataView(frame.buffer).setUint32(0, bytes.length);
  frame.set(bytes, 4);

  return frame;
};

export const session = {
  input: Schema.Struct({ id: Name }),
  error: Schema.Union([
    Invalid,
    NotFound,
    NotMade,
    Missing,
    GuestUnavailable,
    WrongState,
    Unconfirmed,
    Internal,
    Action.Unavailable,
  ]),
};

export const sessionPath = "/session";
export const sessionProtocol = "clankerbox-session";
export const sessionBodyLimit = ByteSize.kibibytes(16);
export const hostSessionWait = Duration.minutes(1);

export const isSessionUpgrade = (headers: Readonly<Record<string, string>>) =>
  headers["upgrade"] === sessionProtocol &&
  (headers["connection"] ?? "")
    .split(",")
    .some((token) => token.trim().toLowerCase() === "upgrade");

export interface SessionContract<A, E> {
  readonly input: Schema.Codec<A, unknown>;
  readonly error: Schema.Codec<E, unknown>;
}

const statusOf = SchemaAST.resolveAt<number>("httpApiStatus");

export const sessionStatus = (error: Error) =>
  Schema.isSchema(error.constructor)
    ? statusOf(error.constructor.ast)
    : undefined;

export const sessionClient = <A, E extends Error>(
  options: Effect.Success<ReturnType<typeof transport>>,
  contract: SessionContract<A, E>
) =>
  Effect.gen(function* () {
    const client = HttpClient.withScope(
      options.transformClient(yield* HttpClient.HttpClient)
    );

    const post = HttpClientRequest.post(sessionPath).pipe(
      HttpClientRequest.prependUrl(options.baseUrl),
      HttpClientRequest.upgrade(sessionProtocol)
    );

    const body = HttpClientRequest.schemaBodyJson(contract.input);

    const refusal = HttpIncomingMessage.schemaBodyJson(
      Schema.Union([contract.error, Action.Unauthenticated])
    );

    return Effect.fnUntraced(function* (input: A) {
      const request = yield* body(post, input).pipe(
        Effect.mapError(
          () => new Invalid({ message: "invalid session target" })
        )
      );

      const response = yield* client.execute(request);

      if (response.status === 101 && isSessionUpgrade(response.headers)) {
        return yield* response.upgrade;
      }

      const unexpected = () =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.StatusCodeError({
            request,
            response,
            description: "expected a session upgrade or a typed refusal",
          }),
        });

      if (response.status < 400) {
        return yield* unexpected();
      }

      const error = yield* refusal(response).pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          sessionBodyLimit
        ),
        Effect.mapError(unexpected)
      );

      return yield* Effect.fail(
        sessionStatus(error) === response.status ? error : unexpected()
      );
    });
  });

const timeout = Duration.sum(
  hostSessionWait,
  Duration.sum(readTimeout, replyTimeout)
);

export const openSession = Effect.fnUntraced(
  function* (connection: Connection, id: string) {
    const options = yield* transport(connection, "caller");
    const connect = yield* sessionClient(options, session);

    return yield* settle(connect({ id }), {
      url: "socket" in connection ? connection.socket : connection.url,
      timeout,
      timedOut: `timed out after ${Duration.format(timeout)}`,
      readOnly: false,
      what: `session ${id}`,
      check:
        "the host may have updated the guest; open a new session explicitly",
    }).pipe(
      Effect.catchTag(
        "Unconfirmed",
        ({ message }) => new Unavailable({ message, readOnly: false })
      )
    );
  },
  (effect, _connection, id) =>
    Effect.mapError(effect, (error) =>
      located(error, { action: "session", id })
    )
);

const writeSize = 16 * 1024;

export const boundedWrites = Stream.mapArray(
  (parts: Array.NonEmptyReadonlyArray<Uint8Array>) =>
    Array.flatMap(parts, (part) =>
      Array.makeBy(Math.ceil(part.length / writeSize), (i) =>
        part.subarray(i * writeSize, (i + 1) * writeSize)
      )
    )
);

export const attach = Effect.fnUntraced(function* (socket: Socket.Socket) {
  const pull = yield* Socket.readerBytes(socket);
  const writer = yield* socket.writer;
  yield* Effect.addFinalizer(() =>
    Effect.ignore(writer.write(new Socket.CloseEvent()))
  );

  return { pull, writer };
});

type Pipe = Effect.Success<ReturnType<typeof attach>>;

export const pump = (from: Pipe, to: Pipe) =>
  Stream.fromPull(Effect.succeed(from.pull)).pipe(
    boundedWrites,
    Stream.runForEach(to.writer.write)
  );
