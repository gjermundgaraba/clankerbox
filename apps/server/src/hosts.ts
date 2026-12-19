import {
  HostHttp,
  HostSession,
  memberPath,
  stoppingStatus,
} from "@clankerbox/host-contract";
import type { HostInfo } from "@clankerbox/host-contract";
import {
  HostError,
  Client,
  readTimeout,
  release,
  version,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Host, Invalid, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import { sessionClient } from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Brand, Context, Data, Duration, Effect, Layer, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { HttpClientError } from "effect/http";

export type FreshBoot = Brand.Branded<string, "FreshBoot">;

const freshBoot = Brand.nominal<FreshBoot>();

export type Fresh = HostInfo & { readonly boot: FreshBoot };

export type Member = Client.Connection & {
  readonly id: string;
  readonly draining: boolean;
};

interface Failed {
  readonly host: string;
  readonly message: string;
  readonly logOnly?: string;
}

export class Unanswered extends Data.TaggedError("Unanswered")<Failed> {}

export class Incompatible extends Data.TaggedError("Incompatible")<Failed> {}

export class Unsent extends Data.TaggedError("Unsent")<Failed> {}

export type Unreachable = Unanswered | Incompatible | Unsent;

const probeConcurrency = 8;

const hostApi = (member: Member) =>
  Effect.gen(function* () {
    const transport = yield* Client.transport(member, "host");
    const url = new URL(transport.baseUrl);
    url.pathname = url.pathname.replace(/\/$/u, "") + memberPath(member.id);
    const options = { ...transport, baseUrl: url.origin + url.pathname };

    return {
      ...(yield* ActionHttp.client(HostHttp, options)),
      session: yield* sessionClient(options, HostSession),
    };
  });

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

export interface Interface {
  readonly members: readonly Member[];
  readonly call: <A, E, R>(
    host: string,
    run: (api: HostApi) => Effect.Effect<A, E, R>,
    within?: Duration.Duration
  ) => Effect.Effect<A, Extract<E, HostError> | Unreachable, R>;
  readonly read: (
    host: string,
    sizes?: Sizes
  ) => Effect.Effect<Fresh, Unreachable>;
  readonly known: (host: string) => HostInfo | undefined;
  readonly checkSizes: (sizes: Sizes) => Effect.Effect<readonly Reached[]>;
  readonly reachAll: Effect.Effect<readonly Reached[]>;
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
    return new Unsent({
      host,
      message: `host ${host} refused the call: ${error.message}`,
    });
  }

  if (Schema.isSchemaError(error)) {
    return new Incompatible({
      host,
      message: `host ${host} answers in another contract than this control plane's: ${error.message.replaceAll(/\s*\n\s*/gu, " ")}`,
    });
  }

  if (Schema.is(Action.Unauthenticated)(error)) {
    return new Unanswered({
      host,
      message: `host ${host} refused the control plane's token: ${error.message}; its entry in the config must name the token whose hash is in the host's callers`,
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

const bounded = <A, E, R>(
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

export const make = (
  members: readonly Member[]
): Effect.Effect<Interface, Invalid, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const apis = new Map(
      yield* Effect.forEach(members, (member) =>
        Effect.map(hostApi(member), (api) => [member.id, api] as const)
      )
    );

    const infos = new Map<string, HostInfo>();
    const refusals = new Map<string, Unsent>();
    const unanswered = new Set<string>();

    const answered = (host: string) =>
      Effect.suspend(() =>
        unanswered.delete(host)
          ? Effect.logInfo(`host ${host} answers again`)
          : Effect.void
      );

    const unanswering = (error: Unreachable) =>
      Effect.suspend(() => {
        const { host, message, logOnly } = error;

        if (error._tag !== "Unanswered") {
          refusals.set(host, new Unsent({ host, message }));
          infos.delete(host);
        }

        const line =
          logOnly === undefined ? message : `${message} (${logOnly})`;

        if (unanswered.has(host)) {
          return Effect.logDebug(line);
        }

        unanswered.add(host);

        return Effect.logWarning(line);
      });

    const reaching = <A, E, R>(
      host: string,
      run: (api: HostApi) => Effect.Effect<A, E, R>,
      within: Duration.Duration = readTimeout
    ): Effect.Effect<A, Extract<E, HostError> | Unreachable, R> =>
      Effect.suspend(
        (): Effect.Effect<A, Extract<E, HostError> | Unreachable, R> => {
          const api = apis.get(host);

          return api === undefined
            ? Effect.fail(
                new Unsent({
                  host,
                  message: `host ${host} isn't in the control plane's config`,
                })
              )
            : bounded(
                host,
                run(api).pipe(
                  Effect.catchIf(
                    (error: E): error is Extract<E, HostError> =>
                      isHostError(error),
                    Effect.fail,
                    (error) => Effect.fail(unusable(host, error))
                  )
                ),
                within
              );
        }
      );

    const call: Interface["call"] = (host, run, within) =>
      Effect.suspend(() => {
        const refused = refusals.get(host);

        return refused === undefined
          ? reaching(host, run, within).pipe(
              Effect.tap(() => answered(host)),
              Effect.tapError((error) =>
                isHostError(error) ? answered(host) : unanswering(error)
              )
            )
          : Effect.fail(refused);
      });

    const read = (host: string, sizes?: Sizes) =>
      Effect.gen(function* () {
        const info = yield* reaching(host, (api) =>
          api.readHost(sizes === undefined ? {} : { sizes })
        ).pipe(
          Effect.catchTag(["Invalid", "Unsent"], ({ _tag, message }) =>
            Effect.fail(
              new Incompatible({
                host,
                message:
                  _tag === "Unsent"
                    ? message
                    : `host ${host} refused the read: ${message}`,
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
            message: `host ${host} calls itself ${info.id}; its entry in the config must use that ID`,
          });
        }

        const { unsizable: _refusal, ...stable } = info;
        infos.set(host, stable);

        return { ...info, boot: freshBoot(info.boot) };
      }).pipe(
        Effect.tap(() => {
          refusals.delete(host);

          return answered(host);
        }),
        Effect.tapError(unanswering)
      );

    const reachAll = (sizes?: Sizes) =>
      Effect.forEach(
        members,
        (member) =>
          read(member.id, sizes).pipe(
            Effect.match({
              onSuccess: (info): Reached => ({
                member,
                info,
                problem: undefined,
              }),
              onFailure: (error): Reached => ({
                member,
                info: undefined,
                problem: error,
              }),
            })
          ),
        { concurrency: probeConcurrency }
      );

    return {
      members,
      call,
      read,
      known: (host) => infos.get(host),
      reachAll: reachAll(),
      checkSizes: reachAll,
    } satisfies Interface;
  });

export const layer = (
  members: readonly Member[]
): Layer.Layer<Hosts, Invalid, HttpClient.HttpClient> =>
  Layer.effect(Hosts, make(members));
