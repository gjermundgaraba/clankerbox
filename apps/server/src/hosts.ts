import {
  HostHttp,
  HostSession,
  memberPath,
  stoppingStatus,
} from "@clankerbox/host-contract";
import type { HostInfo } from "@clankerbox/host-contract";
import {
  HostError,
  versionHeader,
  readTimeout,
  release,
  version,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Host, Internal, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import { sessionClient } from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Brand, Context, Data, Duration, Effect, Schema, Stream } from "effect";
import type { Semaphore } from "effect";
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

const hostApi = (id: string, client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const options = {
      baseUrl: `http://host.invalid${memberPath(id)}`,
      transformClient: HttpClient.mapRequest(
        HttpClientRequest.setHeader(versionHeader, version)
      ),
    };

    return {
      ...(yield* ActionHttp.client(HostHttp, options)),
      session: yield* sessionClient(options, HostSession),
    };
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));

type HostApi = Effect.Success<ReturnType<typeof hostApi>>;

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
  run: (api: HostApi) => Effect.Effect<A, E, R>
) => Effect.Effect<A, Extract<E, HostError> | Unreachable, R>;

export interface Interface {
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

const replied = (host: string, reason: Reply) =>
  reason.response.status === stoppingStatus &&
  reason.response.headers["content-type"] === undefined
    ? `host ${host} is stopping: it replied HTTP 503 with no body, as a host's server does to each request while the host stops`
    : `host ${host} didn't answer as the host contract says: ${unexpected(reason)}`;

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
        message: replied(host, error.reason),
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

export interface Link {
  readonly wait: Semaphore.Semaphore;
  readonly change: Semaphore.Semaphore;
  readonly client: HttpClient.HttpClient;
  readonly valid: () => boolean;
}

const lost = (host: string) =>
  new Unanswered({
    host,
    message: `host ${host} disconnected before answering`,
  });

const checked = <A, E, R>(
  host: string,
  link: Link,
  run: (api: HostApi) => Effect.Effect<A, E, R>
): Effect.Effect<A, Extract<E, HostError> | Unreachable, R> =>
  Effect.flatMap(hostApi(host, link.client), run).pipe(
    Effect.catchIf(
      (error: E): error is Extract<E, HostError> => isHostError(error),
      Effect.fail,
      (error) => Effect.fail(unusable(host, error))
    ),
    Effect.matchEffect({
      onSuccess: (answer) =>
        link.valid() ? Effect.succeed(answer) : Effect.fail(lost(host)),
      onFailure: (error) => Effect.fail(link.valid() ? error : lost(host)),
    })
  );

export const probe = Effect.fnUntraced(function* (
  host: string,
  link: Link,
  sizes?: Sizes
) {
  const info = yield* checked(host, link, (api) =>
    api.readHost(sizes === undefined ? {} : { sizes })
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

  const using = <A, E, R>(
    host: string,
    send: (link: Link) => Effect.Effect<A, E | Unreachable, R>,
    within: Duration.Duration = readTimeout,
    readOnly = false
  ): Effect.Effect<A, E | Unreachable, R> =>
    Effect.suspend((): Effect.Effect<A, E | Unreachable, R> => {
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

      return bounded(host, send(link), within);
    }).pipe(
      Effect.tap(() => answered(host)),
      Effect.tapError((error) =>
        error instanceof Unsent ||
        error instanceof Unanswered ||
        error instanceof Incompatible
          ? report(error)
          : answered(host)
      )
    );

  const read: Interface["read"] = (host, sizes) =>
    using(host, (link) => probe(host, link, sizes), readTimeout, true);

  const call: Interface["call"] = (host, run, within) =>
    using(host, (link) => checked(host, link, run), within);

  const reach = (member: Member, sizes?: Sizes) =>
    Effect.match(read(member.id, sizes), {
      onSuccess: (info): Reached => ({ member, info, problem: undefined }),
      onFailure: (problem): Reached => ({ member, info: undefined, problem }),
    });

  return {
    fleet,
    operation: (host, lane, run) =>
      using(
        host,
        (link) =>
          link[lane].withPermit(
            Effect.gen(function* () {
              if (!link.valid()) {
                return yield* lost(host);
              }

              return yield* run((ask) =>
                bounded(host, checked(host, link, ask), readTimeout)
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
