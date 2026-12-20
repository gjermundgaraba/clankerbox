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
  Struct,
} from "effect";
import type { Scope } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import {
  actionsByName as actions,
  Http,
  longestHold,
  replyTimeout,
} from "./api.ts";
import type { Declared } from "./api.ts";
import { describeIssues } from "./describe.ts";
import {
  Internal,
  Invalid,
  located,
  Unavailable,
  Unconfirmed,
} from "./errors.ts";
import type { Busy, ClankerboxError } from "./errors.ts";
import { withMachine } from "./holds.ts";
import { newRequestId } from "./ids.ts";
import { version, versionHeader } from "./release.ts";
import { secretKind } from "./resources.ts";
import type {
  Machine,
  OperationResult,
  MachineOperation,
} from "./resources.ts";
import { sessionTimeout } from "./session-timeout.ts";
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
  kind: "caller"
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

export const transport = (connection: Connection, kind: "caller") =>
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
      secretKind(Redacted.value(token)) !== "caller"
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
 * no reply, or a reply the client couldn't use. The built-in `Action.Unavailable`
 * and a declared `Unconfirmed` arrive as `Unavailable`, safe and unsafe to retry respectively.
 */
export type ErrorOf<N extends ServerAction> =
  | Exclude<Declared<N>, Unconfirmed>
  | Invalid
  | Unavailable
  | Internal;

export interface Options {
  /**
   * How long a mutation or followOperation may take, its reply and its wait for its machine or build to
   * rest together, unbounded by default, as a snapshot build can take hours. One that outlasts it
   * fails `Unavailable`: one whose reply hadn't come may have run, and one whose wait it cut is saved
   * and still acts on the server. The limit applies to each hold request separately, never to the callback or individual reads.
   */
  readonly timeout?: Duration.Duration | undefined;
  /** Base time to wait for a reply, `replyTimeout` by default, before adding a read hold. */
  readonly replyTimeout?: Duration.Duration | undefined;
  /**
   * Return after admission. Placement, a resize or a held stop may still need
   * host checks before the server can accept or refuse the request.
   */
  readonly noWait?: boolean | undefined;
}

/** A delete of a resource that is already gone is `absent`: done either way. */
export type Deleted = "deleted" | "absent";

type Changes =
  | "createMachine"
  | "startMachine"
  | "retryMachine"
  | "stopMachine"
  | "resizeMachine"
  | "deleteMachine";

const identified = <A extends { readonly requestId?: string }>(input: A) =>
  input.requestId === undefined
    ? { ...input, requestId: newRequestId() }
    : input;

type Submissions = Changes | "createSnapshot";

type Payload<N extends ServerAction> = N extends Submissions | "saveHooks"
  ? Omit<Input<N>, "requestId"> & { readonly requestId?: string }
  : Input<N>;

/**
 * To recover a lost reply with lookupRequest, pass a saved newRequestId() as requestId
 * on a build, lifecycle change or hook save. Otherwise the SDK generates one and reports
 * it on a lost reply. Recover by reading, not resending: even a missing receipt
 * doesn't rule out later delivery. Only renewal of a live hold retries automatically.
 *
 * Unless noWait, a build or lifecycle change waits on its own operation. A failed
 * operation fails the wait with its error and operationId. If the wait ends early,
 * follow that operationId. A Busy refusal names the blocking operation instead.
 * A recorded refusal (`refused` in lookupRequest) queues nothing. Use a fresh ID
 * after resolving it. Receipts expire seven days after refusal or completion.
 *
 * Force on stop, resize or delete overrides holds only. An accepted disruptive
 * change revokes all holds even if it later fails. A no-op keeps them.
 * Forced deletion destroys the working disk even if someone is using it.
 *
 * Use withMachine for visitors. Calling startMachine directly with idleOnly
 * requires a live holdId and refuses a running machine instead of joining it.
 *
 * Project startup failure is a successful operation with `machine.startup._tag` of `notReady`.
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
  /**
   * Hold through acquisition and the callback's scope, always waiting for startup.
   * With idleOnly, join a running machine or start one stopped for inactivity.
   * This mode waits for a competing start or an earlier stop. Neither mode retries the callback.
   * A request ID identifies only a possible start. It never deduplicates the
   * callback. Check effects before repeating work after losing a hold.
   */
  readonly withMachine: <A, E, R>(
    input: Omit<Payload<"startMachine">, "holdId">,
    use: (machine: Machine) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | ClankerboxError, Exclude<R, Scope.Scope>>;
  /** Wait for an operation by ID even with noWait. */
  readonly followOperation: (input: {
    readonly id: string;
  }) => Effect.Effect<OperationResult, ClankerboxError>;
};

export class Client extends Context.Service<Client, Interface>()(
  "@gjermundgaraba/clankerbox-sdk/Client"
) {}

const strictInput = <A>(action: {
  readonly name: ServerAction;
  readonly input: Schema.Decoder<A>;
}) => {
  const decode = Schema.decodeUnknownEffect(action.input, {
    onExcessProperty: "error",
  });

  return (input: unknown) =>
    decode(input).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({ action: action.name, message: describeIssues(error) })
      )
    );
};

const decodeAcquisition = strictInput({
  name: "startMachine",
  input: Schema.Struct(
    Struct.omit(actions.startMachine.input.fields, ["holdId"])
  ),
});

const decodePublication = strictInput(actions.publishEndpoint);
const decodeSaveHooks = strictInput(actions.saveHooks);
const decodeGetHooks = strictInput(actions.getHooks);

const serverApi = (connection: Connection) =>
  Effect.flatMap(transport(connection, "caller"), (options) =>
    ActionHttp.client(Http, options)
  );

type ServerApi = Effect.Success<ReturnType<typeof serverApi>>;

type WireError = Exclude<
  ActionHttp.MethodError<Actions[ServerAction]>,
  ClankerboxError
>;

type Methods = {
  readonly [N in ServerAction]: (
    input: Input<N>
  ) => Effect.Effect<Success<N>, Exclude<Declared<N>, Unconfirmed> | WireError>;
};

type CallContext = {
  readonly url: string;
  readonly timeout: Duration.Duration;
  readonly timedOut: string;
  readonly readOnly: boolean;
  readonly what: string;
} & ({ readonly recover: string } | { readonly check: string });

const causeDetail = (error: HttpClientError.HttpClientError): string =>
  error.cause instanceof Error ? error.cause.message : error.message;

const checkResource = (action: ServerAction, subject: string | undefined) => {
  if (action === "unpublishEndpoint") {
    return "repeat unpublish with the same endpoint ID to confirm removal";
  }

  if (action === "holdMachine") {
    return "no work began; an unused hold may remain until it expires";
  }

  if (action === "promoteTerminalHold") {
    return "the hold may have transferred; do not retry promotion";
  }

  if (action === "releaseHold" || action === "renewHold") {
    return "the hold may expire; check any work before continuing";
  }

  return subject === undefined
    ? "list machines to check"
    : `read ${subject} to see`;
};

const recovery = (
  action: ServerAction,
  input: Input<ServerAction>,
  subject: string | undefined
) => {
  if (action === "publishEndpoint" && "guestPort" in input) {
    return {
      recover: `guest port ${input.guestPort} may be public. Check clankerbox endpoints ${input.id} and unpublish unwanted endpoints by ID. An empty list can precede late delivery. Don't retry automatically or use this port privately while uncertain.`,
    };
  }

  return !actions[action].readOnly && "requestId" in input
    ? { recover: `look up request ${input.requestId}` }
    : { check: checkResource(action, subject) };
};

const unanswered = (context: CallContext, detail: string): Unavailable => {
  if (context.readOnly) {
    return new Unavailable({
      message: `the control plane (${context.url}) didn't answer ${context.what}: ${detail}`,
      readOnly: true,
    });
  }

  const check = "recover" in context ? context.recover : context.check;

  return new Unavailable({
    message: `no usable reply from the control plane to ${context.what} (${detail}); the action may have run: ${check}`,
    readOnly: false,
  });
};

const unexpected = (
  context: CallContext,
  error: { readonly message: string }
): Internal =>
  new Internal({
    message: `the control plane answered ${context.what} unexpectedly: ${error.message}`,
  });

const cutByStopOrProxy: ReadonlySet<number> = new Set([502, 503, 504]);

const isWireError = (error: unknown): error is WireError =>
  HttpClientError.isHttpClientError(error) ||
  Schema.isSchemaError(error) ||
  Schema.is(Action.BuiltIn)(error) ||
  error instanceof Unconfirmed;

const fromHttp = (
  failure: HttpClientError.HttpClientError,
  context: CallContext
): Unavailable | Internal => {
  const status = failure.response?.status;

  if (
    status !== undefined &&
    ("recover" in context || cutByStopOrProxy.has(status))
  ) {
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

const fromWireError = (
  error: WireError,
  context: CallContext
): Invalid | Unavailable | Internal =>
  Match.valueTags(error, {
    HttpClientError: (failure) => fromHttp(failure, context),
    InvalidInput: ({ message }) =>
      new Invalid({
        message: `${context.what}: the request doesn't match the action's input: ${message}`,
      }),
    SchemaError: () =>
      "check" in context
        ? new Internal({ message: "the control plane's reply didn't decode" })
        : unanswered(context, "unreadable reply"),
    Unauthenticated: ({ message }) =>
      new Invalid({
        message: `the control plane refused this caller: ${message}; use a caller token from clankerbox-server token add for this control plane`,
      }),
    Forbidden: (failure) => unexpected(context, failure),
    Unavailable: ({ message }) => new Unavailable({ message, readOnly: true }),
    Unconfirmed: ({ message }) => new Unavailable({ message, readOnly: false }),
  });

export const settle = <A, E, R>(
  call: Effect.Effect<A, E | WireError, R>,
  context: CallContext
): Effect.Effect<A, E | Invalid | Unavailable | Internal, R> =>
  call.pipe(
    Effect.catchIf(isWireError, (error) =>
      Effect.fail(fromWireError(error, context))
    ),
    Effect.timeoutOrElse({
      duration: context.timeout,
      orElse: () => Effect.fail(unanswered(context, context.timedOut)),
    })
  );

const outageRetry = Duration.millis(250);

/** How long to wait for contact with the control plane and the host running the operation. */
export const outageLimit = Duration.minutes(2);

const waitEnded = (operationId: string | undefined, why: string): Unavailable =>
  operationId === undefined
    ? new Unavailable({ message: why, readOnly: true })
    : new Unavailable({
        message: `accepted: ${why}; the request is saved; follow operation ${operationId}`,
        readOnly: false,
      });

const pending = (row: OperationResult) =>
  row.status === "building" || row.status === "pending";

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
  operationId: string | undefined,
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
                operationId,
                `${subject} didn't rest within ${Duration.format(budget.timeout)}`
              )
            ),
        })
  );

const rested = <A extends OperationResult>(
  read: Effect.Effect<A, ClankerboxError>,
  subject: string,
  deadline: Deadline | undefined,
  recorded?: A
) => {
  const contacted = Effect.suspend(() => {
    let last: Unavailable | undefined;

    return read.pipe(
      Effect.retry({
        while: (error) => {
          if (error._tag !== "Unavailable" || !error.readOnly) {
            return false;
          }

          last = error;

          return true;
        },
        schedule: Schedule.spaced(outageRetry),
      }),
      Effect.timeoutOrElse({
        duration: outageLimit,
        orElse: () =>
          Effect.fail(
            last ??
              new Unavailable({
                message: `the control plane didn't answer within ${Duration.format(outageLimit)}`,
                readOnly: true,
              })
          ),
      })
    );
  });

  const wait = contacted.pipe(
    Effect.repeat({ while: pending }),
    Effect.mapError((error) =>
      recorded === undefined ? error : waitEnded(recorded.id, error.message)
    )
  );

  const result =
    recorded !== undefined && !pending(recorded)
      ? Effect.succeed(recorded)
      : bounded(wait, recorded?.id, subject, deadline);

  return Effect.filterOrFail(
    result,
    (row) => row.status !== "failed",
    (row) =>
      row.error ??
      new Internal({ message: `operation ${row.id} failed without a reason` })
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
      { timeout: base = reply, deadline }: Sent = {}
    ): Effect.Effect<Success<N>, ErrorOf<N>> =>
      Effect.flatMap(timeLeft(deadline), (budget) => {
        const timeout =
          "holdSeconds" in input && input.holdSeconds !== undefined
            ? Duration.sum(base, Duration.seconds(input.holdSeconds))
            : base;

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
          ...recovery(name, input, subject),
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

    const follow = <N extends Submissions | "getOperation">(
      action: N,
      id: string,
      deadline: Deadline | undefined,
      recorded?: Success<N>
    ) => {
      const subject =
        recorded !== undefined && "machine" in recorded
          ? recorded.machine.id
          : id;

      const matches = (row: OperationResult): row is Success<N> =>
        row.id === id && Schema.is(actions[action].success)(row);

      return rested(
        call(
          "getOperation",
          { id, holdSeconds: Duration.toSeconds(longestHold) },
          id
        ).pipe(
          Effect.filterOrFail(
            matches,
            () => new Internal({ message: "unexpected operation reply" })
          )
        ),
        subject,
        deadline,
        recorded
      ).pipe(
        Effect.mapError((error) =>
          located(error, {
            action,
            id: subject,
            operationId: id,
            made: action === "createMachine" ? subject : undefined,
          })
        )
      );
    };

    const submission = <N extends Submissions>(
      action: N,
      skipWait = noWait
    ) => {
      const validate = strictInput<Input<N>>(actions[action]);

      return bounding(
        (deadline) => (input: Payload<N>) =>
          Effect.flatMap(validate(identified(input)), (checked) => {
            const target = "id" in checked ? checked.id : undefined;
            const subject = "name" in checked ? checked.name : target;

            return send(action, checked, subject, { deadline }).pipe(
              Effect.filterOrElse(
                () => skipWait,
                (recorded) => follow(action, recorded.id, deadline, recorded)
              ),
              Effect.mapError((error) =>
                located(error, { requestId: checked.requestId })
              )
            );
          })
      );
    };

    const holdBudget = {
      timeout: Duration.min(
        replyTimeout,
        Duration.min(reply, timeout ?? reply)
      ),
    };

    const usage: Pick<
      Interface,
      "getMachine" | "holdMachine" | "renewHold" | "releaseHold"
    > = {
      getMachine: (input) => send("getMachine", input, input.id),
      holdMachine: (input) => send("holdMachine", input, input.id, holdBudget),
      renewHold: (input) => send("renewHold", input, input.id, holdBudget),
      releaseHold: (input) => send("releaseHold", input, input.id, holdBudget),
    };

    const acquire = withMachine({
      ...usage,
      startMachine: submission("startMachine", false),
      followBlocker: bounding((deadline) =>
        Effect.fnUntraced(function* (
          id: string,
          busy: Busy,
          allowStop: boolean
        ) {
          const { operationId } = busy;

          if (operationId === undefined) {
            return yield* busy;
          }

          const op = yield* send(
            "getOperation",
            { id: operationId },
            operationId,
            { deadline }
          );

          if (
            op.id !== operationId ||
            !("machine" in op) ||
            op.machine.id !== id ||
            !(op.command === "start" || (allowStop && op.command === "stop"))
          ) {
            return yield* busy;
          }

          yield* follow("getOperation", operationId, deadline, op);

          return op.command;
        })
      ),
    });

    return {
      ...usage,
      promoteTerminalHold: (input) =>
        send("promoteTerminalHold", input, input.id, {
          timeout: Duration.min(sessionTimeout, timeout ?? sessionTimeout),
        }),
      withMachine: (input, use) =>
        Effect.gen(function* () {
          const request = yield* decodeAcquisition(identified(input));

          return yield* acquire(request, use);
        }),
      listHosts: (input) => send("listHosts", input ?? {}),
      getCapacity: (input) => send("getCapacity", input ?? {}),
      listSnapshots: (input) => send("listSnapshots", input ?? {}),
      listMachines: (input) => send("listMachines", input ?? {}),
      publishEndpoint: bounding(
        (deadline) => (input: Payload<"publishEndpoint">) =>
          Effect.flatMap(decodePublication(input), (request) =>
            send("publishEndpoint", request, request.id, { deadline })
          )
      ),
      listEndpoints: (input) => send("listEndpoints", input, input.id),
      unpublishEndpoint: bounding(
        (deadline) => (input: Payload<"unpublishEndpoint">) =>
          send("unpublishEndpoint", input, input.endpointId, { deadline })
      ),
      getSnapshot: (input) => send("getSnapshot", input, input.id),
      getHooks: (input) =>
        Effect.flatMap(decodeGetHooks(input), (request) =>
          send("getHooks", request, request.id)
        ),
      saveHooks: bounding(
        (deadline) => (input: Payload<"saveHooks">) =>
          Effect.flatMap(decodeSaveHooks(identified(input)), (request) =>
            send("saveHooks", request, request.name, { deadline }).pipe(
              Effect.mapError((error) =>
                located(error, { requestId: request.requestId })
              )
            )
          )
      ),
      lookupRequest: (input) => send("lookupRequest", input, input.requestId),
      getOperation: (input) => send("getOperation", input, input.id),
      followOperation: bounding(
        (deadline) =>
          ({ id }) =>
            follow("getOperation", id, deadline)
      ),
      createMachine: submission("createMachine"),
      startMachine: submission("startMachine"),
      retryMachine: submission("retryMachine"),
      stopMachine: submission("stopMachine"),
      resizeMachine: submission("resizeMachine"),
      createSnapshot: submission("createSnapshot"),
      deleteMachine: (input) =>
        submission("deleteMachine")(input).pipe(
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
