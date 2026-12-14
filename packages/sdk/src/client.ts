import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import {
  Clock,
  Context,
  DateTime,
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
import { version, versionHeader } from "./release.ts";
import {
  secretKind,
  buildRests,
  checkpointRests,
  isResting,
} from "./resources.ts";
import type {
  TokenKind,
  Build,
  Checkpoint,
  Machine,
  Template,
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
   * How long a mutation may take, its reply and its wait for its machine, checkpoint or build to
   * rest together, unbounded by default, as a template's build can take hours. One that outlasts it
   * fails `Unavailable`: one whose reply hadn't come may have run, and one whose wait it cut is saved
   * and still acts on the server. Reads and exec calls do not use this limit.
   */
  readonly timeout?: Duration.Duration | undefined;
  /** Base time to wait for a reply, `replyTimeout` by default, before adding a read hold or exec budget. */
  readonly replyTimeout?: Duration.Duration | undefined;
  /** Answer a mutation as soon as the server has recorded it, instead of waiting for its rest. */
  readonly noWait?: boolean | undefined;
}

/** A delete of a resource that is already gone is `absent`: done either way. */
export type Deleted = "deleted" | "absent";

type Reads = "getMachine" | "getCheckpoint" | "getTemplate";

type Deletes = Extract<ServerAction, `delete${string}`>;

type Waits =
  | "createMachine"
  | "startMachine"
  | "stopMachine"
  | "resizeMachine"
  | "forkMachine"
  | "restoreMachine"
  | "captureCheckpoint"
  | "buildTemplate"
  | Deletes;

/**
 * One method per action, named and typed as in the contract, its input optional where each of its
 * fields is. Each request on a machine, checkpoint or build waits until it rests at what it asked,
 * unless `noWait`, failing also `Superseded` by a later request and with what its reads find, such as
 * an error a step leaves on the resource, and a delete answers whether it found the resource. `execMachine` waits
 * `timeoutSeconds`, `endTimeout`, `readTimeout` for a step under way on the machine and the reply
 * timeout for the answer, or for as long as the command runs when there is none.
 */
export type Interface = {
  readonly [N in ServerAction]: (
    ...input: Record<string, never> extends Input<N>
      ? [input?: Input<N>]
      : [input: Input<N>]
  ) => Effect.Effect<
    N extends Deletes ? Deleted : Success<N>,
    N extends Waits ? ClankerboxError : ErrorOf<N>
  >;
};

/**
 * The server answers a mutation once it has recorded it, and the client waits by reading. Nothing
 * retries a mutation: one whose reply is lost is `Unavailable`, and the caller reads the resource
 * to see what happened. Only a wait's reads go on through an outage, of the server or of a
 * machine's host, for two minutes, and then end `Unavailable`, the request saved. A wait follows
 * the machine it asked, by `createdAt`: one deleted and made again under its name is `Superseded`
 * by the delete, and so is a checkpoint's. A delete's wait ends when its row goes.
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
  readonly target: string | undefined;
}

const causeDetail = (error: HttpClientError.HttpClientError): string =>
  error.cause instanceof Error ? error.cause.message : error.message;

const unanswered = (context: CallContext, detail: string): Unavailable =>
  context.readOnly
    ? new Unavailable({
        message: `the control plane (${context.url}) didn't answer ${context.what}: ${detail}`,
        readOnly: true,
      })
    : new Unavailable({
        message: `no reply from the control plane to ${context.what} (${detail}); the action may have run: read ${context.target ?? "the resource"} to see`,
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

const making =
  (name: string) =>
  (error: ClankerboxError): ClankerboxError =>
    located(error, { made: name });

const mayHaveRun = (error: ClankerboxError): boolean =>
  error._tag === "Unavailable" && !error.readOnly;

const namingWhatMayExist = <
  A,
  B,
  E1 extends ClankerboxError,
  E2 extends ClankerboxError,
>(
  made: string,
  sent: Effect.Effect<A, E1>,
  waited: (recorded: A) => Effect.Effect<B, E2>
): Effect.Effect<B, ClankerboxError> =>
  Effect.flatMap(
    Effect.mapError(sent, (error) =>
      mayHaveRun(error) ? making(made)(error) : error
    ),
    (recorded) => Effect.mapError(waited(recorded), making(made))
  );

const following = <R extends { readonly createdAt: DateTime.Utc }>(
  read: Effect.Effect<R, ClankerboxError>,
  { createdAt }: R
): Effect.Effect<Option.Option<R>, ClankerboxError> =>
  read.pipe(
    Effect.map((found) =>
      DateTime.Equivalence(found.createdAt, createdAt)
        ? Option.some(found)
        : Option.none()
    ),
    Effect.catchTag("NotFound", () => Effect.succeedNone)
  );

const outageRetry = Duration.millis(250);

/** How long a wait rides out a control plane that doesn't answer before it ends `Unavailable`. */
export const outageLimit = Duration.minutes(2);

const saved = (subject: string, why: string): Unavailable =>
  new Unavailable({
    message: `${why}; the request is saved, and acts on the server: read ${subject} to see`,
    readOnly: false,
  });

type Verdict<A> = Option.Option<Effect.Effect<A, ClankerboxError>>;

/** What a wait on a machine waits for: a wish, or a resize, which any wish but a delete lets run first. */
export type Asked = Machine["desired"] | "resize";

type CheckpointAsked = "ready" | "deleted";

const awaited = (asked: Asked | CheckpointAsked): string =>
  asked === "resize" ? "its resize rested" : `it got to ${asked}`;

const gone = <R>(
  recorded: R,
  what: string,
  asked: Asked | CheckpointAsked
): Effect.Effect<R, Superseded> =>
  asked === "deleted"
    ? Effect.succeed(recorded)
    : Effect.fail(
        new Superseded({
          message: `${what} was deleted before ${awaited(asked)}`,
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

const ended = <R extends Checkpoint | Build>(
  row: R,
  what: string
): Verdict<R> =>
  Option.some(
    row.phase === "ready"
      ? Effect.succeed(row)
      : Effect.fail(
          row.error ??
            new Internal({
              message: `${what} ${row.id} failed, saying nothing`,
            })
        )
  );

const checkpointAnswer = <R>(
  found: Option.Option<Checkpoint>,
  recorded: R,
  id: string,
  asked: CheckpointAsked
): Verdict<Checkpoint | R> => {
  if (Option.isNone(found)) {
    return Option.some(gone(recorded, `checkpoint ${id}`, asked));
  }

  return checkpointRests(found.value)
    ? ended(found.value, "checkpoint")
    : Option.none();
};

const builtAt =
  (id: string) =>
  (template: Template): Verdict<Build> => {
    const build = template.builds.find((each) => each.id === id);

    if (build === undefined) {
      return Option.some(
        Effect.fail(
          new Internal({
            message: `build ${id} is gone from template ${template.id}`,
          })
        )
      );
    }

    return buildRests(build) ? ended(build, "build") : Option.none();
  };

interface Deadline {
  readonly at: Duration.Duration;
  readonly timeout: Duration.Duration;
}

interface Sent {
  readonly made?: string | undefined;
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
              saved(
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
      Effect.fail(saved(subject, message))
    ),
    Effect.flatMap((value) => Option.getOrElse(verdict(value), () => looked))
  );

  return bounded(looked, subject, deadline).pipe(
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
      { made, timeout = reply, deadline }: Sent = {}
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
          target: made ?? subject,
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
          following(heldRead("getMachine", id), recorded).pipe(
            Effect.flatMap((found) =>
              Effect.transposeOption(Option.map(found, heard))
            )
          ),
          Option.match({
            onNone: () => Option.some(gone(recorded, `machine ${id}`, asked)),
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

    const checkpointRest = <R>(
      id: string,
      asked: CheckpointAsked,
      action: ServerAction,
      recorded: R,
      deadline: Deadline | undefined
    ): Effect.Effect<Checkpoint | R, ClankerboxError> =>
      unlessNoWait<Checkpoint | R>(
        recorded,
        rested(
          heldRead("getCheckpoint", id).pipe(
            Effect.asSome,
            Effect.catchTag("NotFound", () => Effect.succeedNone)
          ),
          (found) => checkpointAnswer(found, recorded, id, asked),
          action,
          id,
          deadline
        )
      );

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

    const stopMachine =
      (deadline: Deadline | undefined): Interface["stopMachine"] =>
      (input) => {
        const { capture } = input;

        return capture === undefined
          ? asking("stopMachine", "stopped")(deadline)(input)
          : namingWhatMayExist(
              capture.name,
              send("stopMachine", input, input.id, { deadline }),
              (recorded) =>
                Effect.tap(
                  machineRest(recorded, "stopped", "stopMachine", deadline),
                  () =>
                    checkpointRest(
                      capture.name,
                      "ready",
                      "stopMachine",
                      undefined,
                      deadline
                    )
                )
            );
      };

    const execMachine: Interface["execMachine"] = (input) =>
      send("execMachine", input, input.id, {
        timeout: Duration.sum(execWait(input.timeoutSeconds), reply),
      });

    return {
      listHosts: (input) => send("listHosts", input ?? {}),
      getCapacity: (input) => send("getCapacity", input ?? {}),
      listTemplates: (input) => send("listTemplates", input ?? {}),
      listMachines: (input) => send("listMachines", input ?? {}),
      listCheckpoints: (input) => send("listCheckpoints", input ?? {}),
      getMachine: (input) => send("getMachine", input, input.id),
      getCheckpoint: (input) => send("getCheckpoint", input, input.id),
      getTemplate: (input) => send("getTemplate", input, input.id),
      execMachine,
      createMachine: bounding(
        (deadline) => (input) =>
          namingWhatMayExist(
            input.id,
            send("createMachine", input, input.id, {
              made: input.id,
              deadline,
            }),
            (recorded) =>
              machineRest(recorded, "running", "createMachine", deadline)
          )
      ),
      startMachine: bounding(asking("startMachine", "running")),
      stopMachine: bounding(stopMachine),
      resizeMachine: bounding(
        (deadline) => (input) =>
          Effect.flatMap(
            send("resizeMachine", input, input.id, { deadline }),
            (recorded) =>
              machineRest(recorded, "resize", "resizeMachine", deadline)
          )
      ),
      forkMachine: bounding(
        (deadline) => (input) =>
          namingWhatMayExist(
            input.name,
            send("forkMachine", input, input.machine, {
              made: input.name,
              deadline,
            }),
            (recorded) =>
              machineRest(recorded, "running", "forkMachine", deadline)
          )
      ),
      restoreMachine: bounding(
        (deadline) => (input) =>
          namingWhatMayExist(
            input.name,
            send("restoreMachine", input, input.checkpoint, {
              made: input.name,
              deadline,
            }),
            (recorded) =>
              machineRest(recorded, "running", "restoreMachine", deadline)
          )
      ),
      captureCheckpoint: bounding(
        (deadline) => (input) =>
          namingWhatMayExist(
            input.name,
            send("captureCheckpoint", input, input.machine, {
              made: input.name,
              deadline,
            }),
            (recorded) =>
              checkpointRest(
                recorded.id,
                "ready",
                "captureCheckpoint",
                recorded,
                deadline
              )
          )
      ),
      buildTemplate: bounding(
        (deadline) => (input) =>
          Effect.flatMap(
            send("buildTemplate", input, input.template, { deadline }),
            (recorded) =>
              unlessNoWait(
                recorded,
                rested(
                  heldRead("getTemplate", input.template),
                  builtAt(recorded.id),
                  "buildTemplate",
                  recorded.id,
                  deadline
                )
              )
          )
      ),
      deleteTemplate: bounding(
        (deadline) =>
          ({ id }) =>
            deleting(send("deleteTemplate", { id }, id, { deadline }))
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
      deleteCheckpoint: bounding(
        (deadline) =>
          ({ id }) =>
            deleting(
              send("deleteCheckpoint", { id }, id, { deadline }),
              (recorded) =>
                checkpointRest(
                  id,
                  "deleted",
                  "deleteCheckpoint",
                  recorded,
                  deadline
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
