import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import {
  ByteSize,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Schedule,
  Redacted,
  Schema,
  SchemaAST,
  Scope,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpIncomingMessage,
} from "effect/http";

import {
  actionsByName as actions,
  execWait,
  Http,
  longestHold,
  replyTimeout,
} from "./api.ts";
import type { Declared } from "./api.ts";
import {
  Internal,
  Invalid,
  located,
  Unavailable,
  Unconfirmed,
} from "./errors.ts";
import type { ClankerboxError } from "./errors.ts";
import { Name, newRequestId } from "./ids.ts";
import { version, versionHeader } from "./release.ts";
import { secretKind } from "./resources.ts";
import type {
  TokenKind,
  OperationResult,
  MachineOperation,
} from "./resources.ts";
import { readToken } from "./setup.ts";

const HttpsUrl = Schema.String.check(
  Schema.makeFilter(
    (url) =>
      (URL.canParse(url) && new URL(url).protocol === "https:") ||
      "an HTTPS URL"
  )
);

export type Connection =
  | { readonly url: string; readonly token: Redacted.Redacted }
  | { readonly socket: string };

export const ConnectionFile = Schema.Union([
  Schema.Struct({ socket: Schema.NonEmptyString }),
  Schema.Struct({ url: HttpsUrl, token: Schema.NonEmptyString }),
]);

export const readConnection = (
  config: typeof ConnectionFile.Type,
  relative: (file: string) => string,
  kind: TokenKind
) =>
  "socket" in config
    ? Effect.succeed<Connection>({ socket: relative(config.socket) })
    : Effect.map(
        readToken(relative(config.token), kind),
        (token): Connection => ({ url: config.url, token })
      );

export class Sockets extends Context.Service<
  Sockets,
  (socket: string) => Effect.Effect<HttpClient.HttpClient, Invalid>
>()("@gjermundgaraba/clankerbox-sdk/Sockets") {}

export const transport = (connection: Connection, kind: TokenKind) =>
  Effect.gen(function* () {
    const versioned = HttpClientRequest.setHeader(versionHeader, version);

    if ("socket" in connection) {
      const sockets = yield* Effect.serviceOption(Sockets);

      if (
        Option.isNone(sockets) ||
        "url" in connection ||
        "token" in connection
      ) {
        return yield* new Invalid({
          message:
            "a socket connection needs the SDK's Node transport and no url or token",
        });
      }

      const client = yield* sockets.value(connection.socket);

      return {
        baseUrl: "http://localhost",
        transformClient: () => HttpClient.mapRequest(client, versioned),
      };
    }

    if (!Schema.is(HttpsUrl)(connection.url)) {
      return yield* new Invalid({ message: "the server URL must use HTTPS" });
    }

    const { token } = connection;

    if (
      !Redacted.isRedacted(token) ||
      secretKind(Redacted.value(token)) !== kind
    ) {
      return yield* new Invalid({
        message: `HTTPS requires a ${kind} token from clankerbox-server token add`,
      });
    }

    return {
      baseUrl: connection.url,
      transformClient: HttpClient.mapRequest((request) =>
        HttpClientRequest.bearerToken(versioned(request), token)
      ),
    };
  });

export const session = {
  input: Schema.Struct({ id: Name }),
  error: Schema.Union([...actions.execMachine.error, Action.Unavailable]),
};

export const sessionPath = "/session";
export const sessionProtocol = "clankerbox-session";
export const sessionBodyLimit = ByteSize.kibibytes(16);
export const hostSessionWait = Duration.seconds(57);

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

type Actions = typeof actions;

export type ServerAction = keyof Actions;

type Success<N extends ServerAction> = Actions[N]["success"]["Type"];

type Input<N extends ServerAction> = Actions[N]["input"]["Type"];

/**
 * What a call of `N` fails with: an error the action declares, which always includes `Invalid`, or
 * no reply, or a reply the client couldn't use. `Unconfirmed` and the built-in `Action.Unavailable`
 * arrive as `Unavailable`.
 */
export type ErrorOf<N extends ServerAction> =
  | Declared<N>
  | Invalid
  | Unavailable
  | Internal;

export interface Options {
  /**
   * How long a mutation or followOperation may take, its reply and its wait for its machine or build to
   * rest together, unbounded by default, as a snapshot build can take hours. One that outlasts it
   * fails `Unavailable`: one whose reply hadn't come may have run, and one whose wait it cut is saved
   * and still acts on the server. Individual reads and exec calls do not use this limit.
   */
  readonly timeout?: Duration.Duration | undefined;
  /** Base time to wait for a reply, `replyTimeout` by default, before adding a read hold or exec budget. */
  readonly replyTimeout?: Duration.Duration | undefined;
  /** Answer a mutation as soon as the server has recorded it, instead of waiting for its rest. */
  readonly noWait?: boolean | undefined;
}

/** A delete of a resource that is already gone is `absent`: done either way. */
export type Deleted = "deleted" | "absent";

type Changes =
  | "createMachine"
  | "startMachine"
  | "stopMachine"
  | "resizeMachine"
  | "deleteMachine";

const identified = <A>(input: A, requestId: string) => ({
  ...input,
  requestId,
});

type Submissions = Changes | "createSnapshot";

type Payload<N extends ServerAction> = N extends Submissions
  ? Omit<Input<N>, "requestId"> & { readonly requestId?: string }
  : Input<N>;

/**
 * Save newRequestId() before submitting a build or lifecycle change and pass it as requestId
 * to recover a lost reply with lookupRequest. If omitted, the SDK generates it and includes
 * it on errors. Mutations are never retried. Unless noWait, each waits on its own operation,
 * not the resource's current state. A failed operation fails the wait with its error.
 */
export type Interface = {
  readonly [N in ServerAction]: (
    ...input: Record<string, never> extends Payload<N>
      ? [input?: Payload<N>]
      : [input: Payload<N>]
  ) => Effect.Effect<
    N extends "deleteSnapshot"
      ? Deleted
      : N extends "deleteMachine"
        ? MachineOperation | "absent"
        : Success<N>,
    N extends Submissions | "deleteSnapshot" ? ClankerboxError : ErrorOf<N>
  >;
} & {
  /** Wait for an operation by ID even with noWait. */
  readonly followOperation: (input: {
    readonly id: string;
  }) => Effect.Effect<OperationResult, ClankerboxError>;
};

export class Client extends Context.Service<Client, Interface>()(
  "@gjermundgaraba/clankerbox-sdk/Client"
) {}

const serverApi = (connection: Connection) =>
  Effect.flatMap(transport(connection, "caller"), (options) =>
    ActionHttp.client(Http, options)
  );

type ServerApi = Effect.Success<ReturnType<typeof serverApi>>;

type Undeclared = Exclude<
  ActionHttp.MethodError<Actions[ServerAction]>,
  ClankerboxError
>;

type Methods = {
  readonly [N in ServerAction]: (
    input: Input<N>
  ) => Effect.Effect<Success<N>, Declared<N> | Undeclared>;
};

interface CallContext {
  readonly url: string;
  readonly timeout: Duration.Duration;
  readonly timedOut: string;
  readonly readOnly: boolean;
  readonly what: string;
  readonly check: string;
}

const causeDetail = (error: HttpClientError.HttpClientError): string =>
  error.cause instanceof Error ? error.cause.message : error.message;

const checkResource = (subject: string | undefined) =>
  subject === undefined ? "list machines to check" : `read ${subject} to see`;

const unanswered = (context: CallContext, detail: string): Unavailable =>
  context.readOnly
    ? new Unavailable({
        message: `the control plane (${context.url}) didn't answer ${context.what}: ${detail}`,
        readOnly: true,
      })
    : new Unavailable({
        message: `no reply from the control plane to ${context.what} (${detail}); the action may have run: ${context.check}`,
        readOnly: false,
      });

const unexpected = (
  context: CallContext,
  error: { readonly message: string }
): Internal =>
  new Internal({
    message: `the control plane answered ${context.what} unexpectedly: ${error.message}`,
  });

const cutByStopOrProxy: ReadonlySet<number> = new Set([502, 503, 504]);

const isUndeclared = (error: unknown): error is Undeclared =>
  HttpClientError.isHttpClientError(error) ||
  Schema.isSchemaError(error) ||
  Schema.is(Action.BuiltIn)(error) ||
  Schema.is(Unconfirmed)(error);

const fromHttp = (
  failure: HttpClientError.HttpClientError,
  context: CallContext
): Unavailable | Internal => {
  const status = failure.response?.status;

  if (status !== undefined && cutByStopOrProxy.has(status)) {
    return unanswered(context, `HTTP ${status}`);
  }

  return Match.value(failure.reason).pipe(
    Match.tag("TransportError", () =>
      unanswered(context, causeDetail(failure))
    ),
    Match.when(
      {
        _tag: "DecodeError",
        cause: (cause: unknown) =>
          cause !== undefined && !(cause instanceof SyntaxError),
      },
      () => unanswered(context, causeDetail(failure))
    ),
    Match.orElse(() => unexpected(context, failure))
  );
};

const fromUndeclared = (
  error: Undeclared,
  context: CallContext
): Invalid | Unavailable | Internal =>
  Match.valueTags(error, {
    HttpClientError: (failure) => fromHttp(failure, context),
    InvalidInput: ({ message }) =>
      new Invalid({
        message: `${context.what}: the request doesn't match the action's input: ${message}`,
      }),
    SchemaError: ({ message }) =>
      new Internal({
        message: `the control plane's reply didn't decode: ${message}`,
      }),
    Unauthenticated: ({ message }) =>
      new Invalid({
        message: `the control plane refused this caller: ${message}; use a caller token from clankerbox-server token add for this control plane`,
      }),
    Forbidden: (failure) => unexpected(context, failure),
    Unavailable: ({ message }) => new Unavailable({ message, readOnly: true }),
    Unconfirmed: ({ message }) => new Unavailable({ message, readOnly: false }),
  });

export const settle = <A, E, R>(
  call: Effect.Effect<A, E | Undeclared, R>,
  context: CallContext
): Effect.Effect<A, E | Invalid | Unavailable | Internal, R> =>
  call.pipe(
    Effect.catchIf(isUndeclared, (error) =>
      Effect.fail(fromUndeclared(error, context))
    ),
    Effect.timeoutOrElse({
      duration: context.timeout,
      orElse: () => Effect.fail(unanswered(context, context.timedOut)),
    })
  );

const outageRetry = Duration.millis(250);

/** How long a wait rides out a control plane that doesn't answer before it ends `Unavailable`. */
export const outageLimit = Duration.minutes(2);

const waitEnded = (
  action: ServerAction,
  subject: string,
  why: string
): Unavailable =>
  actions[action].readOnly
    ? new Unavailable({ message: why, readOnly: true })
    : new Unavailable({
        message: `${why}; the request is saved, and acts on the server: read ${subject} to see`,
        readOnly: false,
      });

const finished = (
  row: OperationResult
): Option.Option<Effect.Effect<OperationResult, ClankerboxError>> => {
  if (row.status === "building" || row.status === "pending") {
    return Option.none();
  }

  return Option.some(
    row.status === "failed"
      ? Effect.fail(
          row.error ??
            new Internal({
              message: `operation ${row.id} failed without a reason`,
            })
        )
      : Effect.succeed(row)
  );
};

interface Deadline {
  readonly at: Duration.Duration;
  readonly timeout: Duration.Duration;
}

interface Sent {
  readonly timeout?: Duration.Duration | undefined;
  readonly deadline?: Deadline | undefined;
}

const timeLeft = (deadline: Deadline | undefined) =>
  deadline === undefined
    ? Effect.undefined
    : Effect.map(Clock.monotonicTimeNanos, (now) => ({
        left: Duration.max(
          Duration.zero,
          Duration.subtract(deadline.at, Duration.nanos(now))
        ),
        timeout: deadline.timeout,
      }));

const bounded = <A, E>(
  wait: Effect.Effect<A, E>,
  action: ServerAction,
  subject: string,
  deadline: Deadline | undefined
): Effect.Effect<A, E | Unavailable> =>
  Effect.flatMap(timeLeft(deadline), (budget) =>
    budget === undefined
      ? wait
      : Effect.timeoutOrElse(wait, {
          duration: budget.left,
          orElse: () =>
            Effect.fail(
              waitEnded(
                action,
                subject,
                `${subject} didn't rest within ${Duration.format(budget.timeout)}`
              )
            ),
        })
  );

const rested = (
  read: Effect.Effect<OperationResult, ClankerboxError>,
  action: ServerAction,
  subject: string,
  deadline: Deadline | undefined,
  recorded?: OperationResult
) => {
  const looked: Effect.Effect<OperationResult, ClankerboxError> = read.pipe(
    Effect.retry({
      while: ({ _tag }) => _tag === "Unavailable",
      schedule: Schedule.spaced(outageRetry).pipe(
        Schedule.while(
          ({ elapsed }) => elapsed < Duration.toMillis(outageLimit)
        )
      ),
    }),
    Effect.catchTag("Unavailable", ({ message }) =>
      Effect.fail(waitEnded(action, subject, message))
    ),
    Effect.flatMap((value) => Option.getOrElse(finished(value), () => looked))
  );

  const wait = bounded(looked, action, subject, deadline);

  return (
    recorded === undefined
      ? wait
      : Option.getOrElse(finished(recorded), () => wait)
  ).pipe(Effect.mapError((error) => located(error, { action, id: subject })));
};

/** Connect over HTTPS, or to a local socket with the Node transport. */
export const make = (
  connection: Connection,
  options?: Options
): Effect.Effect<Interface, Invalid, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const url = "socket" in connection ? connection.socket : connection.url;
    const api: ServerApi = yield* serverApi(connection);
    const methods: Methods = api;
    const noWait = options?.noWait === true;

    const reply = options?.replyTimeout ?? replyTimeout;

    const call = <N extends ServerAction>(
      name: N,
      input: Input<N>,
      subject?: string,
      { timeout = reply, deadline }: Sent = {}
    ): Effect.Effect<Success<N>, ErrorOf<N>> =>
      Effect.flatMap(timeLeft(deadline), (budget) => {
        const cut =
          budget !== undefined && Duration.isLessThan(budget.left, timeout);

        return settle(methods[name](input), {
          url,
          timeout: cut ? budget.left : timeout,
          timedOut: cut
            ? `its timeout of ${Duration.format(budget.timeout)} ran out`
            : `timed out after ${Duration.format(timeout)}`,
          readOnly: actions[name].readOnly,
          what: subject === undefined ? name : `${name} ${subject}`,
          check:
            "requestId" in input
              ? `look up request ${input.requestId}`
              : checkResource(subject),
        });
      });

    const send = <N extends ServerAction>(
      name: N,
      input: Input<N>,
      subject?: string,
      sent?: Sent
    ): Effect.Effect<Success<N>, ErrorOf<N>> =>
      call(name, input, subject, sent).pipe(
        Effect.mapError((error) =>
          located(error, { action: name, id: subject })
        )
      );

    const timeout = options?.timeout;

    const started: Effect.Effect<Deadline | undefined> =
      timeout === undefined
        ? Effect.undefined
        : Effect.map(Clock.monotonicTimeNanos, (now) => ({
            at: Duration.sum(Duration.nanos(now), timeout),
            timeout,
          }));

    const bounding =
      <Args extends readonly unknown[], A, E>(
        mutation: (
          deadline: Deadline | undefined
        ) => (...args: Args) => Effect.Effect<A, E>
      ) =>
      (...args: Args): Effect.Effect<A, E> =>
        Effect.flatMap(started, (deadline) => mutation(deadline)(...args));

    const follow = (
      target: OperationResult | { readonly id: string },
      action: Submissions | "getOperation",
      deadline: Deadline | undefined
    ) => {
      const { id } = target;
      const subject = "machine" in target ? target.machine.id : id;

      return rested(
        call(
          "getOperation",
          { id, holdSeconds: Duration.toSeconds(longestHold) },
          id,
          { timeout: Duration.sum(longestHold, reply) }
        ).pipe(
          Effect.filterOrFail(
            (row) =>
              row.status !== "pending" || row.machine.phase !== "waiting",
            () =>
              new Unavailable({
                readOnly: true,
                message: "the machine’s host can't be reached",
              })
          )
        ),
        action,
        subject,
        deadline,
        "status" in target ? target : undefined
      ).pipe(
        Effect.mapError((error) =>
          located(error, {
            operationId: id,
            made: action === "createMachine" ? subject : undefined,
          })
        )
      );
    };

    const submission = <N extends Submissions>(
      action: N,
      identify: (input: Payload<N>, requestId: string) => Input<N>
    ) =>
      bounding((deadline) => (input: Payload<N>) => {
        const requestId = input.requestId ?? newRequestId();
        const request = identify(input, requestId);
        const target = "id" in request ? request.id : undefined;
        const subject = "name" in request ? request.name : target;

        const matches = (op: OperationResult): op is Success<N> =>
          Schema.is(actions[action].success)(op);

        return send(action, request, subject, { deadline }).pipe(
          Effect.filterOrElse(
            () => noWait,
            (recorded) =>
              follow(recorded, action, deadline).pipe(
                Effect.filterOrFail(
                  matches,
                  () => new Internal({ message: "Unexpected operation type" })
                )
              )
          ),
          Effect.mapError((error) => located(error, { requestId }))
        );
      });

    const execMachine: Interface["execMachine"] = (input) =>
      send("execMachine", input, input.id, {
        timeout: Duration.sum(execWait(input.timeoutSeconds), reply),
      });

    return {
      listHosts: (input) => send("listHosts", input ?? {}),
      getCapacity: (input) => send("getCapacity", input ?? {}),
      listSnapshots: (input) => send("listSnapshots", input ?? {}),
      listMachines: (input) => send("listMachines", input ?? {}),
      getMachine: (input) => send("getMachine", input, input.id),
      getSnapshot: (input) => send("getSnapshot", input, input.id),
      lookupRequest: (input) => send("lookupRequest", input, input.requestId),
      getOperation: (input) => send("getOperation", input, input.id),
      followOperation: bounding(
        (deadline) =>
          ({ id }) =>
            follow({ id }, "getOperation", deadline)
      ),
      execMachine,
      createMachine: submission("createMachine", identified),
      startMachine: submission("startMachine", identified),
      stopMachine: submission("stopMachine", identified),
      resizeMachine: submission("resizeMachine", identified),
      createSnapshot: submission("createSnapshot", identified),
      deleteMachine: (input) =>
        submission(
          "deleteMachine",
          identified
        )(input).pipe(
          Effect.catchTag("NotFound", (error) =>
            error.operationId === undefined
              ? Effect.succeed("absent" as const)
              : Effect.fail(error)
          )
        ),
      deleteSnapshot: bounding(
        (deadline) =>
          ({ id }) =>
            send("deleteSnapshot", { id }, id, { deadline }).pipe(
              Effect.as("deleted" as const),
              Effect.catchTag("NotFound", () =>
                Effect.succeed("absent" as const)
              )
            )
      ),
    } satisfies Interface;
  });

export const layer = (
  connection: Connection,
  options?: Options
): Layer.Layer<Client, Invalid, HttpClient.HttpClient> =>
  Layer.effect(Client, make(connection, options));
