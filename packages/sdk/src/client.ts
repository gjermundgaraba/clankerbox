import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Schedule,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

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
  Missing,
  Superseded,
  Unavailable,
  Unconfirmed,
} from "./errors.ts";
import type { ClankerboxError } from "./errors.ts";
import { newRequestId } from "./ids.ts";
import { version, versionHeader } from "./release.ts";
import { secretKind, isResting } from "./resources.ts";
import type {
  TokenKind,
  Machine,
  SnapshotOperation,
  SnapshotRequest,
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
   * How long a mutation or followSnapshotOperation may take, its reply and its wait for its machine or build to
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

type Reads = "getMachine" | "getSnapshotOperation";

type Deletes = Extract<ServerAction, `delete${string}`>;

type Waits =
  | "createMachine"
  | "startMachine"
  | "stopMachine"
  | "resizeMachine"
  | "createSnapshot"
  | Deletes;

/**
 * For lost replies, pass a saved newRequestId() as createSnapshot's requestId, then use
 * lookupSnapshotRequest. If omitted the SDK generates it and includes it on errors.
 * One method per action, named and typed as in the contract, its input optional where each of its
 * fields is. Each request on a machine or build waits until it rests at what it asked,
 * unless `noWait`, failing also `Superseded` by a later request and with what its reads find, such as
 * an error a step leaves on the resource, and a delete answers whether it found the resource. `execMachine` waits
 * `timeoutSeconds`, `endTimeout`, `readTimeout` for a step under way on the machine and the reply
 * timeout for the answer, or for as long as the command runs when there is none.
 */
export type Interface = {
  readonly [N in ServerAction]: (
    ...input: N extends "createSnapshot"
      ? [input: SnapshotRequest]
      : Record<string, never> extends Input<N>
        ? [input?: Input<N>]
        : [input: Input<N>]
  ) => Effect.Effect<
    N extends Deletes ? Deleted : Success<N>,
    N extends Waits ? ClankerboxError : ErrorOf<N>
  >;
} & {
  /** Wait for publication by operation ID even with `noWait`, failing with the build's error. */
  readonly followSnapshotOperation: (input: {
    readonly id: string;
  }) => Effect.Effect<SnapshotOperation, ClankerboxError>;
};

/**
 * The server answers a mutation once it has recorded it, and the client waits by reading. Nothing
 * retries a mutation: one whose reply is lost is `Unavailable`, and the caller reads the resource
 * to see what happened. Only a wait's reads go on through an outage, of the server or of a
 * machine's host, for two minutes. A wait follows the machine or snapshot operation by ID.
 * A machine delete's wait ends when its row goes.
 */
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

const settle = <A, E>(
  call: Effect.Effect<A, E | Undeclared>,
  context: CallContext
): Effect.Effect<A, E | Invalid | Unavailable | Internal> =>
  call.pipe(
    Effect.catchIf(isUndeclared, (error) =>
      Effect.fail(fromUndeclared(error, context))
    ),
    Effect.timeoutOrElse({
      duration: context.timeout,
      orElse: () => Effect.fail(unanswered(context, context.timedOut)),
    })
  );

const deleting = <R>(
  sent: Effect.Effect<R | null, ClankerboxError>,
  waited: (recorded: R) => Effect.Effect<unknown, ClankerboxError> = () =>
    Effect.void
) =>
  sent.pipe(
    Effect.flatMap((recorded) =>
      recorded === null ? Effect.void : waited(recorded)
    ),
    Effect.as<Deleted>("deleted"),
    Effect.catchTag("NotFound", () => Effect.succeed<Deleted>("absent"))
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

type Verdict<A> = Option.Option<Effect.Effect<A, ClankerboxError>>;

/** What a wait on a machine waits for: a wish, or a resize, which any wish but a delete lets run first. */
export type Asked = Machine["desired"] | "resize";

const awaited = (asked: Asked): string =>
  asked === "resize" ? "its resize rested" : `it got to ${asked}`;

const gone = (
  recorded: Machine,
  asked: Asked
): Effect.Effect<Machine, Superseded> =>
  asked === "deleted"
    ? Effect.succeed(recorded)
    : Effect.fail(
        new Superseded({
          message: `machine ${recorded.id} was deleted before ${awaited(asked)}`,
          by: "deleted",
        })
      );

const kept = (desired: Machine["desired"], asked: Asked): boolean =>
  asked === "resize" ? desired !== "deleted" : desired === asked;

export const answerOf = (
  machine: Machine,
  asked: Asked
): Effect.Effect<Machine, ClankerboxError> => {
  const { id, desired, phase, error } = machine;

  if (!kept(desired, asked)) {
    return Effect.fail(
      new Superseded({
        message: `a later request asked machine ${id} to be ${desired} before ${awaited(asked)}`,
        by: desired,
      })
    );
  }

  if (phase === "failed") {
    return Effect.fail(
      error ?? new Internal({ message: `machine ${id} failed, saying nothing` })
    );
  }

  if (phase === "lost") {
    return Effect.fail(
      new Missing({
        message: `machine ${id} is missing from the ${machine.runtime} runtime; delete it`,
        machine: id,
      })
    );
  }

  return Effect.succeed(machine);
};

const heard = (machine: Machine): Effect.Effect<Machine, Unavailable> =>
  machine.phase === "waiting"
    ? Effect.fail(
        new Unavailable({
          message: `machine ${machine.id}'s host can't be reached`,
          readOnly: true,
        })
      )
    : Effect.succeed(machine);

const published = (row: SnapshotOperation): Verdict<SnapshotOperation> => {
  if (row.status === "building") {
    return Option.none();
  }

  return Option.some(
    row.status === "published"
      ? Effect.succeed(row)
      : Effect.fail(
          row.error ??
            new Internal({
              message: `snapshot operation ${row.id} failed without a reason`,
            })
        )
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

const rested = <A, B>(
  read: Effect.Effect<A, ClankerboxError>,
  verdict: (value: A) => Verdict<B>,
  action: ServerAction,
  subject: string,
  deadline: Deadline | undefined
): Effect.Effect<B, ClankerboxError> => {
  const looked: Effect.Effect<B, ClankerboxError> = read.pipe(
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
    Effect.flatMap((value) => Option.getOrElse(verdict(value), () => looked))
  );

  return bounded(looked, action, subject, deadline).pipe(
    Effect.mapError((error) => located(error, { action, id: subject }))
  );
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

    const unlessNoWait = <A>(
      recorded: A,
      wait: Effect.Effect<A, ClankerboxError>
    ): Effect.Effect<A, ClankerboxError> =>
      noWait ? Effect.succeed(recorded) : wait;

    const heldRead = <N extends Reads>(name: N, id: string) =>
      call(name, { id, holdSeconds: Duration.toSeconds(longestHold) }, id, {
        timeout: Duration.sum(longestHold, reply),
      });

    const snapshotRest = (
      id: string,
      action: "getSnapshotOperation" | "createSnapshot",
      deadline: Deadline | undefined
    ) =>
      rested(
        heldRead("getSnapshotOperation", id),
        published,
        action,
        id,
        deadline
      );

    const machineRest = (
      recorded: Machine,
      asked: Asked,
      action: ServerAction,
      deadline: Deadline | undefined
    ): Effect.Effect<Machine, ClankerboxError> => {
      const { id } = recorded;

      if (!kept(recorded.desired, asked)) {
        return answerOf(recorded, asked);
      }

      return unlessNoWait(
        recorded,
        rested(
          heldRead("getMachine", id).pipe(
            Effect.flatMap(heard),
            Effect.asSome,
            Effect.catchTag("NotFound", () =>
              Effect.succeed(Option.none<Machine>())
            )
          ),
          Option.match({
            onNone: () => Option.some(gone(recorded, asked)),
            onSome: (machine) =>
              isResting(machine.phase)
                ? Option.some(answerOf(machine, asked))
                : Option.none(),
          }),
          action,
          id,
          deadline
        )
      );
    };

    const asking =
      <N extends "startMachine" | "stopMachine">(
        name: N,
        desired: Machine["desired"]
      ) =>
      (deadline: Deadline | undefined) =>
      (input: Input<N>) =>
        Effect.flatMap(send(name, input, input.id, { deadline }), (recorded) =>
          machineRest(recorded, desired, name, deadline)
        );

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
      lookupSnapshotRequest: (input) =>
        send("lookupSnapshotRequest", input, input.requestId),
      getSnapshotOperation: (input) =>
        send("getSnapshotOperation", input, input.id),
      followSnapshotOperation: bounding(
        (deadline) =>
          ({ id }) =>
            snapshotRest(id, "getSnapshotOperation", deadline)
      ),
      execMachine,
      createMachine: bounding(
        (deadline) => (input) =>
          Effect.flatMap(
            send("createMachine", input, undefined, { deadline }),
            (recorded) =>
              Effect.mapError(
                machineRest(recorded, "running", "createMachine", deadline),
                (error) => located(error, { made: recorded.id })
              )
          )
      ),
      startMachine: bounding(asking("startMachine", "running")),
      stopMachine: bounding(asking("stopMachine", "stopped")),
      resizeMachine: bounding(
        (deadline) => (input) =>
          Effect.flatMap(
            send("resizeMachine", input, input.id, { deadline }),
            (recorded) =>
              machineRest(recorded, "resize", "resizeMachine", deadline)
          )
      ),
      createSnapshot: bounding((deadline) => (input) => {
        const requestId = input.requestId ?? newRequestId();

        return send("createSnapshot", { ...input, requestId }, input.name, {
          deadline,
        }).pipe(
          Effect.flatMap((recorded) =>
            unlessNoWait(
              recorded,
              snapshotRest(recorded.id, "createSnapshot", deadline)
            )
          ),
          Effect.mapError((error) => located(error, { requestId }))
        );
      }),
      deleteSnapshot: bounding(
        (deadline) =>
          ({ id }) =>
            deleting(send("deleteSnapshot", { id }, id, { deadline }))
      ),
      deleteMachine: bounding(
        (deadline) =>
          ({ id }) =>
            deleting(
              send("deleteMachine", { id }, id, { deadline }),
              (recorded) =>
                machineRest(recorded, "deleted", "deleteMachine", deadline)
            )
      ),
    } satisfies Interface;
  });

export const layer = (
  connection: Connection,
  options?: Options
): Layer.Layer<Client, Invalid, HttpClient.HttpClient> =>
  Layer.effect(Client, make(connection, options));
