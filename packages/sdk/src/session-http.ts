import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Array,
  ByteSize,
  Duration,
  Effect,
  Exit,
  Schema,
  SchemaAST,
  Scope,
  Stream,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpIncomingMessage,
} from "effect/http";
import { Socket } from "effect/socket";

import { actionsByName as actions, readTimeout, replyTimeout } from "./api.ts";
import { settle, transport } from "./client.ts";
import type { Connection } from "./client.ts";
import { Invalid, located } from "./errors.ts";
import { Name } from "./ids.ts";

export const session = {
  input: Schema.Struct({ id: Name }),
  error: Schema.Union([...actions.execMachine.error, Action.Unavailable]),
};

export const sessionPath = "/session";
export const sessionProtocol = "clankerbox-session";
export const sessionBodyLimit = ByteSize.kibibytes(16);
export const hostSessionWait = Duration.minutes(1);

export const isSessionUpgrade = (headers: Readonly<Record<string, string>>) =>
  headers["upgrade"] === sessionProtocol &&
  headers["connection"]?.toLowerCase() === "upgrade";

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

    return Effect.fnUntraced(
      function* (input: A) {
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
      },
      (effect) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(yield* Effect.scope);

          return yield* Scope.provide(effect, scope).pipe(
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
          );
        })
    );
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
      readOnly: true,
      what: `session ${id}`,
      check: "open a fresh session",
    });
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
