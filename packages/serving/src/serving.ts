import { lstatSync, unlinkSync } from "node:fs";
import { IncomingMessage, Server as HttpServer } from "node:http";
import { Server as HttpsServer } from "node:https";
import { connect } from "node:net";
import type { Socket as NetSocket } from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  describeFileError,
  readTimeout,
  HostId,
  Internal,
  Invalid,
  IpAddress,
  Port,
  secretKind,
  release,
  version,
  versionHeader,
} from "@gjermundgaraba/clankerbox-sdk";
import { checkSocket } from "@gjermundgaraba/clankerbox-sdk/node";
import * as Session from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import type { Scope } from "effect";
import {
  Headers,
  HttpIncomingMessage,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type { Socket } from "effect/socket";

import { callerInConstantTime, readCallers } from "./callers.ts";
import type { Caller } from "./callers.ts";
import { reconnect } from "./dial.ts";
import type { Destination } from "./dial.ts";
import { memberHeader, path as linkPath, runLink, upgraded } from "./link.ts";
import type { Peer } from "./link.ts";

const internalStatus = 500;

const pathOf = (url: string) => url.replace(/[?#].*$/su, "");

const answer = (response: HttpServerResponse.HttpServerResponse) =>
  response.body._tag === "Uint8Array"
    ? [new TextDecoder().decode(response.body.body)]
    : [];

export const journal = HttpMiddleware.make(
  <E, R>(
    app: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      R | HttpServerRequest.HttpServerRequest
    >
  ) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Effect.onExit(app, (exit) => {
        const fields = {
          "http.method": request.method,
          "http.url": pathOf(request.url),
        };

        if (Exit.isSuccess(exit)) {
          const status = { ...fields, "http.status": exit.value.status };

          return exit.value.status === internalStatus
            ? Effect.annotateLogs(
                Effect.logError(
                  "a request answered Internal",
                  ...answer(exit.value)
                ),
                status
              )
            : Effect.annotateLogs(
                Effect.logDebug("Sent HTTP response"),
                status
              );
        }

        const [response, cause] = HttpServerError.causeResponseStripped(
          exit.cause
        );

        const status = { ...fields, "http.status": response.status };

        if (Option.isNone(cause) || Cause.hasInterruptsOnly(cause.value)) {
          return Effect.void;
        }

        return response.status === internalStatus
          ? Effect.annotateLogs(
              Effect.logError("a request failed", cause.value),
              status
            )
          : Effect.annotateLogs(Effect.logDebug("Sent HTTP response"), status);
      })
    )
);

const encodeInvalid = Schema.encodeSync(Invalid);

const invalid = (message: string) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(encodeInvalid(new Invalid({ message })), {
      status: 400,
    })
  );

const silentSessionMs = 30_000;

export const sessionRoute = <A, E extends Error, R>(
  contract: Session.SessionContract<A, E>,
  serveSession: (
    input: A,
    accept: Effect.Effect<Socket.Socket, Internal>
  ) => Effect.Effect<void, E, R>
) => {
  const decode = HttpIncomingMessage.schemaBodyJson(contract.input, {
    onExcessProperty: "error",
  });

  const encode = Schema.encodeSync(contract.error);

  return HttpRouter.add("POST", Session.sessionPath, (request) =>
    Effect.gen(function* () {
      const { source } = request;

      if (
        !(source instanceof IncomingMessage) ||
        source.httpVersion !== "1.1" ||
        !Session.isSessionUpgrade(request.headers)
      ) {
        return yield* invalid(
          `expected an HTTP/1.1 upgrade to ${Session.sessionProtocol}`
        );
      }

      const input = yield* decode(request).pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          Session.sessionBodyLimit
        ),
        Effect.timeout(readTimeout),
        Effect.option
      );

      if (Option.isNone(input)) {
        return yield* invalid("invalid session request");
      }

      const { socket } = source;

      const destroy = () => {
        socket.destroy();
      };

      socket.setTimeout(Duration.toMillis(Session.sessionTimeout));
      socket.once("end", destroy);

      const accept = request.upgrade.pipe(
        Effect.mapError(
          () => new Internal({ message: "session upgrade failed" })
        ),
        Effect.tap(() =>
          Effect.sync(() => socket.setTimeout(silentSessionMs, destroy))
        )
      );

      return yield* serveSession(input.value, accept).pipe(
        Effect.match({
          onSuccess: () => HttpServerResponse.empty(),
          onFailure: (error) =>
            HttpServerResponse.jsonUnsafe(encode(error), {
              status: Session.sessionStatus(error) ?? internalStatus,
            }),
        })
      );
    })
  );
};

export const relaySession = Effect.fnUntraced(
  function* (
    host: Socket.Socket,
    accept: Effect.Effect<Socket.Socket, Internal>
  ) {
    const downstream = yield* Session.attach(host);
    const upstream = yield* Session.attach(yield* accept);
    yield* Effect.ignore(
      Effect.raceFirst(
        Session.pump(upstream, downstream),
        Session.pump(downstream, upstream)
      )
    );
  },
  Effect.catchTag("SocketError", () =>
    Effect.fail(new Internal({ message: "session connection failed" }))
  )
);

const versionRefusal = (
  server: string,
  sent: Option.Option<string>
): string | undefined =>
  Option.match(sent, {
    onNone: () =>
      `the request carries no ${versionHeader} header; this ${server} runs clankerbox ${version} and serves only callers of release ${release(version)}`,
    onSome: (caller) =>
      release(caller) === release(version)
        ? undefined
        : `this ${server} runs clankerbox ${version} and the caller is ${caller}; their major.minor must match`,
  });

const versionCheck = (server: string) =>
  HttpRouter.middleware((handle) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const refused = versionRefusal(
        server,
        Headers.get(request.headers, versionHeader)
      );

      return refused === undefined ? handle : invalid(refused);
    })
  );

const refuseBrowsers = (server: string) =>
  HttpRouter.middleware((handle) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Option.match(Headers.get(request.headers, "origin"), {
        onNone: () => handle,
        onSome: (sent) =>
          invalid(
            `this ${server} takes no request that carries Origin, as a browser's does, and this one carries ${sent}: a proxy in front of it must not add Origin`
          ),
      })
    )
  );

interface Tls {
  readonly cert: string;
  readonly key: string;
}

const TlsFiles = Schema.Struct({
  cert: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
});

const readTls = (
  files: typeof TlsFiles.Type,
  resolve: (path: string) => string
): Effect.Effect<Tls, Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const read = (what: "cert" | "key") => {
      const path = resolve(files[what]);

      return fs.readFileString(path).pipe(
        Effect.mapError(
          (error) =>
            new Invalid({
              message: `couldn't read tls.${what} ${path}: ${describeFileError(error)}`,
              file: path,
            })
        )
      );
    };

    return { cert: yield* read("cert"), key: yield* read("key") };
  });

export const ListenerFile = Schema.Union([
  Schema.Struct({ socket: Schema.NonEmptyString }),
  Schema.Struct({
    address: IpAddress,
    port: Port,
    tls: TlsFiles,
    callers: Schema.NonEmptyString,
  }),
]);

export type Listener =
  | { readonly socket: string }
  | {
      readonly address: string;
      readonly port: number;
      readonly tls: Tls;
      readonly callers: readonly Caller[];
    };

export const readListener = (
  listen: typeof ListenerFile.Type,
  relative: (file: string) => string
): Effect.Effect<Listener, Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if ("socket" in listen) {
      return { socket: relative(listen.socket) };
    }

    return {
      ...listen,
      tls: yield* readTls(listen.tls, relative),
      callers: yield* readCallers(relative(listen.callers)),
    };
  });

class ClosingHttp extends HttpServer {
  override close(callback?: (error?: Error) => void) {
    super.close(callback);
    this.closeAllConnections();

    return this;
  }
}

class ClosingHttps extends HttpsServer {
  readonly sockets = new Set<NetSocket>();

  constructor(options: { readonly cert: string; readonly key: string }) {
    super(options);
    this.on("connection", (socket: NetSocket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
  }

  override close(callback?: (error?: Error) => void) {
    super.close(callback);

    for (const socket of this.sockets) {
      socket.destroy();
    }

    return this;
  }
}

export const closingServer = (tls: Tls | undefined): HttpServer =>
  tls === undefined ? new ClosingHttp() : new ClosingHttps(tls);

const bearer = /^Bearer[ \t]+(?<token>\S+)[ \t]*$/iu;

const bearerToken = (headers: Headers.Headers): Option.Option<string> =>
  Option.flatMap(Headers.get(headers, "authorization"), (value) =>
    Option.fromNullishOr(bearer.exec(value)?.groups?.["token"])
  );

const encodeUnauthenticated = Schema.encodeSync(Action.Unauthenticated);

const refused = (message: string) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      encodeUnauthenticated(new Action.Unauthenticated({ message })),
      { status: 401, headers: { "www-authenticate": "Bearer" } }
    )
  );

const requireToken = (listen: Listener) =>
  HttpRouter.middleware((handle) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      if (
        "socket" in listen &&
        !Headers.has(request.headers, "authorization")
      ) {
        return handle;
      }

      return Option.match(bearerToken(request.headers), {
        onNone: () =>
          refused(
            "the control plane takes only a caller with a token, and this request carries none"
          ),
        onSome: (token) =>
          secretKind(token) === "caller" &&
          !("socket" in listen) &&
          callerInConstantTime(listen.callers, token) !== undefined
            ? handle
            : refused("the control plane takes no caller with this token"),
      });
    })
  );

export type Join = (
  id: string,
  token: Redacted.Redacted,
  incompatible: string | undefined
) => Effect.Effect<Peer | 401 | 409 | 400, never, Scope.Scope>;

const isId = Schema.is(HostId);

const connections = (join: Join) =>
  Layer.unwrap(
    Effect.map(Effect.context(), (context) =>
      HttpRouter.add("GET", linkPath, (request) =>
        Effect.gen(function* () {
          const { source } = request;

          if (
            !(source instanceof IncomingMessage) ||
            source.httpVersion !== "1.1" ||
            source.method !== "GET" ||
            source.url !== linkPath ||
            !upgraded(source.headers) ||
            source.headers.expect !== undefined ||
            Object.values(source.headersDistinct).some(
              (values) => values?.length !== 1
            )
          ) {
            return yield* invalid("expected a bodyless host upgrade");
          }

          const id = source.headers[memberHeader];
          const token = Option.getOrUndefined(bearerToken(request.headers));

          if (
            !isId(id) ||
            token === undefined ||
            secretKind(token) !== "host"
          ) {
            return yield* refused("host authorization required");
          }

          const mismatch = versionRefusal(
            "control plane",
            Option.filter(
              Headers.get(request.headers, versionHeader),
              (value) =>
                /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:[-+][a-zA-Z0-9.-]{1,64})?$/u.test(
                  value
                )
            )
          );

          const peer = yield* join(id, Redacted.make(token), mismatch);

          if (peer === 400 || peer === 409 || peer === 401) {
            return HttpServerResponse.empty({ status: peer });
          }

          if (!peer.valid()) {
            return HttpServerResponse.empty({ status: 401 });
          }

          const socket = yield* request.upgrade;
          yield* runLink(socket, peer).pipe(
            Effect.setContext(context),
            Effect.interruptible,
            Effect.ignore,
            Effect.ensuring(
              Effect.sync(() => {
                source.socket.destroy();
              })
            )
          );

          return HttpServerResponse.empty();
        }).pipe(Effect.scoped)
      )
    )
  );

const refusesConnection = (path: string) =>
  Effect.callback<boolean>((resume) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resume(Effect.succeed(false));
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      resume(Effect.succeed(error.code === "ECONNREFUSED"));
    });

    return Effect.sync(() => {
      probe.destroy();
    });
  });

const forBind = (socket: string) =>
  Effect.gen(function* () {
    const { path, existing } = yield* checkSocket(socket);

    if (existing !== undefined && (yield* refusesConnection(path))) {
      yield* Effect.try({
        try: () => {
          const now = lstatSync(path);

          if (
            now.isSocket() &&
            now.dev === existing.dev &&
            now.ino === existing.ino
          ) {
            unlinkSync(path);
          }
        },
        catch: (error) =>
          new Invalid({
            message: `socket ${path}: ${String(error)}`,
            file: path,
          }),
      });
    }

    return path;
  });

const nodeServer = (listen: Listener) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const options =
        "socket" in listen
          ? { path: yield* forBind(listen.socket) }
          : { host: listen.address, port: listen.port };

      const address =
        "socket" in listen ? listen.socket : `${listen.address}:${listen.port}`;

      return Layer.catchTag(
        NodeHttpServer.layer(
          () => {
            const server = closingServer(
              "socket" in listen ? undefined : listen.tls
            );

            server.maxHeadersCount = 0;

            return server;
          },
          { ...options, disablePreemptiveShutdown: true }
        ),
        "ServeError",
        (error) =>
          Layer.effectContext(
            Effect.fail(
              new Internal({
                message: `couldn't listen on ${address}: ${String(error.cause)}`,
              })
            )
          )
      );
    })
  );

export const serve = <E, R>(
  listen: Listener,
  routes: Layer.Layer<never, E, R>,
  join: Join
) =>
  HttpRouter.serve(
    Layer.merge(
      routes.pipe(
        Layer.provide(versionCheck("control plane").layer),
        Layer.provide(requireToken(listen).layer)
      ),
      connections(join)
    ).pipe(Layer.provide(refuseBrowsers("control plane").layer)),
    { disableLogger: true, middleware: journal }
  ).pipe(Layer.provideMerge(nodeServer(listen)));

const prepareMember = Effect.fnUntraced(function* <E, R>(
  routes: Layer.Layer<never, E, R>
) {
  const app = yield* HttpRouter.toHttpEffect(
    routes.pipe(
      Layer.provide(versionCheck("host").layer),
      Layer.provide(refuseBrowsers("host").layer)
    )
  );

  const upgrading = Effect.gen(function* () {
    const { source } = yield* HttpServerRequest.HttpServerRequest;

    if (!(source instanceof IncomingMessage) || source.socket.destroyed) {
      return yield* Effect.interrupt;
    }

    const { socket } = source;

    return yield* Effect.withFiber((fiber) => {
      const reset = () => {
        fiber.interruptUnsafe();
      };

      socket.once("close", reset);

      return Effect.ensuring(
        app,
        Effect.sync(() => {
          socket.off("close", reset);
        })
      );
    });
  }).pipe(Effect.interruptible);

  const create = Effect.fnUntraced(function* (scope: Scope.Scope) {
    const options = { scope, middleware: journal };

    const handle = yield* NodeHttpServer.makeHandler<
      Effect.Services<typeof app>,
      Effect.Error<typeof app>
    >(Effect.interruptible(app), options);

    const upgrade = yield* NodeHttpServer.makeUpgradeHandler<
      Effect.Services<typeof app>,
      Effect.Error<typeof app>
    >(Effect.never, upgrading, options);

    const server = new HttpServer(handle);
    server.maxRequestsPerSocket = 1;
    server.on("upgrade", upgrade);

    return server;
  });

  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof create>>>();

  return (scope: Scope.Scope) => Effect.provideContext(create(scope), context);
}, Effect.provide(NodeHttpServer.layerHttpServices));

export const memberServer = <E, R>(routes: Layer.Layer<never, E, R>) =>
  Effect.flatMap(prepareMember(routes), (make) =>
    Effect.flatMap(Effect.scope, make)
  );

export const connectHost = <E, R>(
  id: string,
  destination: Destination,
  token: Redacted.Redacted,
  routes: Layer.Layer<never, E, R>
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* prepareMember(routes);
      yield* Effect.forkScoped(reconnect(id, destination, token, server));
    })
  );

export { lanes } from "./streams.ts";

export type { Clients } from "./streams.ts";
