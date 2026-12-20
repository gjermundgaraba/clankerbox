import { HostHttp, HostSession, memberPath } from "@clankerbox/host-contract";
import type { HostInfo } from "@clankerbox/host-contract";
import {
  HostError,
  versionHeader,
  readTimeout,
  release,
  version,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Host, Internal, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import {
  sessionClient,
  hostSessionWait,
} from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import {
  Brand,
  Context,
  Data,
  Duration,
  Effect,
  Schema,
  Stream,
  Semaphore,
} from "effect";
import type { Scope } from "effect";
import { HttpClient, HttpClientRequest, HttpClientError } from "effect/http";

export type FreshBoot = Brand.Branded<string, "FreshBoot">;

const freshBoot = Brand.nominal<FreshBoot>();

export type Fresh = HostInfo & { readonly boot: FreshBoot };

export interface Member {
  readonly id: string;
  readonly draining: boolean;
  readonly eligible: (source: "base" | "copy") => boolean;
}

interface Failed {
  readonly host: string;
  readonly message: string;
  readonly logOnly?: string;
}

export class Unanswered extends Data.TaggedError("Unanswered")<Failed> {}

export class Incompatible extends Data.TaggedError("Incompatible")<Failed> {}

export class Unsent extends Data.TaggedError("Unsent")<Failed> {}

export type Unreachable = Unanswered | Incompatible | Unsent;

export const probeConcurrency = 8;

export const linkTo = Effect.fnUntraced(function* (
  id: string,
  clients: Record<
    "read" | "session" | "watch" | "wait" | "change",
    HttpClient.HttpClient
  >,
  lanes: {
    readonly wait: number;
    readonly change: number;
    readonly watch: number;
  },
  valid: () => boolean
) {
  const options = {
    baseUrl: `http://host.invalid${memberPath(id)}`,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.setHeader(versionHeader, version)
    ),
  };

  const actions = (client: HttpClient.HttpClient) =>
    Effect.provideService(
      ActionHttp.client(HostHttp, options),
      HttpClient.HttpClient,
      client
    );

  const session = (client: HttpClient.HttpClient) =>
    Effect.provideService(
      sessionClient(options, HostSession),
      HttpClient.HttpClient,
      client
    );

  const observers = yield* Semaphore.make(lanes.watch);
  let demand = 0;

  const turn = Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        demand += 1;
      }),
      () =>
        Effect.sync(() => {
          demand -= 1;
        })
    );
    yield* observers.takeScoped(1);

    return {
      rotate: Effect.repeat(Effect.sleep("5 seconds"), {
        until: () => demand > lanes.watch,
      }),
    };
  });

  return {
    valid,
    api: {
      ...(yield* actions(clients.read)),
      session: yield* session(clients.session),
    },
    watch: yield* session(clients.watch),
    turn,
    wait: {
      permits: yield* Semaphore.make(lanes.wait),
      api: yield* actions(clients.wait),
    },
    change: {
      permits: yield* Semaphore.make(lanes.change),
      api: yield* actions(clients.change),
    },
  };
});

export type Link = Effect.Success<ReturnType<typeof linkTo>>;

type HostApi = Link["api"];

export type Reached =
  | {
      readonly member: Member;
      readonly info: Fresh;
      readonly problem: undefined;
    }
  | {
      readonly member: Member;
      readonly info: undefined;
      readonly problem: Unreachable;
    };

export const unread = (problem: {
  readonly _tag: string;
}): "incompatible" | "unreachable" =>
  problem._tag === "Incompatible" ? "incompatible" : "unreachable";

type Send = <A, E, R>(
  run: (api: Link["wait"]["api"]) => Effect.Effect<A, E, R>
) => Effect.Effect<A, Extract<E, HostError> | Unreachable, R>;

export interface Interface {
  readonly watch: (host: string) => Effect.Effect<
    {
      readonly rotate: Effect.Effect<void>;
      readonly open: (
        input: typeof HostSession.input.Type
      ) => ReturnType<typeof openWatch>;
    },
    Unreachable,
    Scope.Scope
  >;
  readonly operation: <A, E, R>(
    host: string,
    lane: "wait" | "change",
    run: (send: Send) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | Unreachable, R>;
  readonly fleet: Effect.Effect<
    {
      readonly members: readonly Member[];
      readonly revoked: readonly string[];
    },
    Internal
  >;
  readonly call: <A, E, R>(
    host: string,
    run: (api: HostApi) => Effect.Effect<A, E, R>,
    within?: Duration.Duration
  ) => Effect.Effect<A, Extract<E, HostError> | Unreachable, R>;
  readonly read: (
    host: string,
    sizes?: Sizes
  ) => Effect.Effect<Fresh, Unreachable>;
  readonly checkSizes: (
    sizes: Sizes,
    candidates: readonly Member[]
  ) => Stream.Stream<Reached>;
  readonly reachAll: (
    members: readonly Member[]
  ) => Effect.Effect<readonly Reached[]>;
}

export class Hosts extends Context.Service<Hosts, Interface>()(
  "@clankerbox/server/Hosts"
) {}

export const listed = ({ member, info, problem }: Reached): Host =>
  info === undefined
    ? {
        id: member.id,
        state: unread(problem),
        bases: [],
        problem: problem.message,
      }
    : {
        id: member.id,
        state: member.draining ? "draining" : "up",
        runtime: info.traits.runtime,
        version: info.version,
        runtimeVersion: info.runtimeVersion,
        bases: Object.keys(info.baseSources),
        platform: info.traits.platform,
      };

export const answering = (
  hosts: Interface,
  host: string,
  sizes: Sizes
): Effect.Effect<Fresh, Action.Unavailable> =>
  hosts
    .read(host, sizes)
    .pipe(
      Effect.mapError(({ message }) => new Action.Unavailable({ message }))
    );

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const httpApiClientUndeclaredStatus = "undeclared status code";

type Reply =
  | HttpClientError.StatusCodeError
  | HttpClientError.DecodeError
  | HttpClientError.EmptyBodyError;

const unexpected = (reason: Reply) => {
  const { status } = reason.response;

  if (reason._tag === "EmptyBodyError") {
    return `it replied HTTP ${status} with no body`;
  }

  return reason._tag === "DecodeError" &&
    reason.description === httpApiClientUndeclaredStatus
    ? `it replied HTTP ${status}, which the host contract doesn't declare`
    : `it replied HTTP ${status} with a body the control plane couldn't read`;
};

const unusable = (host: string, error: unknown): Unreachable => {
  if (Schema.is(Action.Forbidden)(error)) {
    return new Incompatible({
      host,
      message: `host ${host} refused the call: ${error.message}`,
    });
  }

  if (Schema.isSchemaError(error)) {
    return new Incompatible({
      host,
      message: `host ${host} answers in another contract than this control plane's`,
    });
  }

  if (!HttpClientError.isHttpClientError(error)) {
    return new Unanswered({
      host,
      message: `host ${host} didn't answer`,
      logOnly: describe(error),
    });
  }

  const logOnly = error.message;

  switch (error.reason._tag) {
    case "EncodeError":
    case "InvalidUrlError": {
      return new Unanswered({
        host,
        message: `host ${host} wasn't called: the control plane couldn't make the request`,
        logOnly,
      });
    }

    case "TransportError": {
      if (error.reason.cause === "busy" || error.reason.cause === "closed") {
        return new Unsent({
          host,
          message: `host ${host} has no stream available`,
        });
      }

      return new Unanswered({
        host,
        message: `host ${host} didn't answer: the connection to it failed`,
        logOnly,
      });
    }

    case "StatusCodeError":
    case "DecodeError":
    case "EmptyBodyError": {
      return new Unanswered({
        host,
        message: `host ${host} didn't answer as the host contract says: ${unexpected(error.reason)}`,
        logOnly,
      });
    }
  }
};

const isHostError = Schema.is(HostError);

export const bounded = <A, E, R>(
  host: string,
  answer: Effect.Effect<A, E, R>,
  within: Duration.Duration
) =>
  Duration.isFinite(within)
    ? Effect.timeoutOrElse(answer, {
        duration: within,
        orElse: () =>
          Effect.fail(
            new Unanswered({
              host,
              message: `host ${host} didn't answer in time`,
            })
          ),
      })
    : answer;

const lost = (host: string) =>
  new Unanswered({
    host,
    message: `host ${host} disconnected before answering`,
  });

const checked = <A, E, R>(
  host: string,
  link: Link,
  answer: Effect.Effect<A, E, R>
): Effect.Effect<A, Extract<E, HostError> | Unreachable, R> =>
  answer.pipe(
    Effect.catchIf(
      (error: E): error is Extract<E, HostError> => isHostError(error),
      Effect.fail,
      (error) => Effect.fail(unusable(host, error))
    ),
    Effect.matchEffect({
      onSuccess: (result) =>
        link.valid() ? Effect.succeed(result) : Effect.fail(lost(host)),
      onFailure: (error) => Effect.fail(link.valid() ? error : lost(host)),
    })
  );

const openWatch = (
  host: string,
  link: Link,
  input: typeof HostSession.input.Type
) => bounded(host, checked(host, link, link.watch(input)), hostSessionWait);

export const probe = Effect.fnUntraced(function* (
  host: string,
  link: Link,
  sizes?: Sizes
) {
  const info = yield* checked(
    host,
    link,
    link.api.readHost(sizes === undefined ? {} : { sizes })
  ).pipe(
    Effect.catchTag("Invalid", ({ message }) =>
      Effect.fail(
        new Incompatible({
          host,
          message: `host ${host} refused the read: ${message}`,
        })
      )
    )
  );

  if (release(info.version) !== release(version)) {
    return yield* new Incompatible({
      host,
      message: `host ${host} runs clankerbox ${info.version}, and this control plane ${version}; their major.minor must match, so upgrade them together`,
    });
  }

  if (info.id !== host) {
    return yield* new Incompatible({
      host,
      message: `host ${host} calls itself ${info.id}; its approved ID must match`,
    });
  }

  return { ...info, boot: freshBoot(info.boot) };
});

export const make = (
  fleet: Interface["fleet"],
  lookup: (id: string) => Link | Incompatible | undefined
): Interface => {
  const unanswered = new Set<string>();

  const report = (problem: Unreachable) => {
    const { host, message, logOnly } = problem;
    const line = logOnly === undefined ? message : `${message} (${logOnly})`;

    if (unanswered.has(host)) {
      return Effect.logDebug(line);
    }

    unanswered.add(host);

    return Effect.logWarning(line);
  };

  const answered = (host: string) =>
    unanswered.delete(host)
      ? Effect.logInfo(`host ${host} answers again`)
      : Effect.void;

  const connected = (host: string, readOnly = false) =>
    Effect.suspend((): Effect.Effect<Link, Unreachable> => {
      const link = lookup(host);

      if (link === undefined || link instanceof Incompatible) {
        return Effect.fail(
          link && readOnly
            ? link
            : new Unsent({
                host,
                message: link?.message ?? `host ${host} is not connected`,
              })
        );
      }

      return Effect.succeed(link);
    }).pipe(Effect.tapError(report));

  const noted = <A, E, R>(host: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tap(() => answered(host)),
      Effect.tapError((error) =>
        error instanceof Unsent ||
        error instanceof Unanswered ||
        error instanceof Incompatible
          ? report(error)
          : answered(host)
      )
    );

  const using = <A, E, R>(
    host: string,
    send: (link: Link) => Effect.Effect<A, E | Unreachable, R>,
    within: Duration.Duration = readTimeout,
    readOnly = false
  ): Effect.Effect<A, E | Unreachable, R> =>
    Effect.flatMap(connected(host, readOnly), (link) =>
      noted(host, bounded(host, send(link), within))
    );

  const watch: Interface["watch"] = Effect.fnUntraced(function* (host: string) {
    const link = yield* connected(host);
    const { rotate } = yield* link.turn;

    if (!link.valid()) {
      return yield* lost(host);
    }

    return {
      rotate,
      open: (input: typeof HostSession.input.Type) =>
        noted(host, openWatch(host, link, input)),
    };
  });

  const read: Interface["read"] = (host, sizes) =>
    using(host, (link) => probe(host, link, sizes), readTimeout, true);

  const call: Interface["call"] = (host, run, within) =>
    using(host, (link) => checked(host, link, run(link.api)), within);

  const reach = (member: Member, sizes?: Sizes) =>
    Effect.match(read(member.id, sizes), {
      onSuccess: (info): Reached => ({ member, info, problem: undefined }),
      onFailure: (problem): Reached => ({ member, info: undefined, problem }),
    });

  return {
    fleet,
    watch,
    operation: (host, lane, run) =>
      using(
        host,
        (link) =>
          link[lane].permits.withPermit(
            Effect.gen(function* () {
              if (!link.valid()) {
                return yield* lost(host);
              }

              return yield* run((ask) =>
                bounded(
                  host,
                  checked(host, link, ask(link[lane].api)),
                  readTimeout
                )
              );
            })
          ),
        Duration.infinity
      ),
    call,
    read,
    reachAll: (members) =>
      Effect.forEach(members, (member) => reach(member), {
        concurrency: probeConcurrency,
      }),
    checkSizes: (sizes, candidates) =>
      Stream.fromIterable(candidates).pipe(
        Stream.mapEffect((member) => reach(member, sizes), {
          concurrency: probeConcurrency,
        })
      ),
  };
};
