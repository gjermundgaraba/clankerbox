import { lstatSync, unlinkSync } from "node:fs";
import { IncomingMessage, Server as HttpServer } from "node:http";
import { Server as HttpsServer } from "node:https";
import { connect } from "node:net";
import type { Socket as NetSocket } from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  Client,
  describeFileError,
  readTimeout,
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
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";
import {
  Headers,
  HttpIncomingMessage,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { Socket } from "effect/socket";

import { callerInConstantTime, readCallers } from "./callers.ts";
import type { Caller } from "./callers.ts";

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
  contract: Client.SessionContract<A, E>,
  serveSession: (
    input: A,
    accept: Effect.Effect<Socket.Socket, Internal>
  ) => Effect.Effect<void, E, R>
) => {
  const decode = HttpIncomingMessage.schemaBodyJson(contract.input, {
    onExcessProperty: "error",
  });

  const encode = Schema.encodeSync(contract.error);

  return HttpRouter.add("POST", Client.sessionPath, (request) =>
    Effect.gen(function* () {
      const { source } = request;

      if (
        !(source instanceof IncomingMessage) ||
        source.httpVersion !== "1.1" ||
        !Client.isSessionUpgrade(request.headers)
      ) {
        return yield* invalid(
          `expected an HTTP/1.1 upgrade to ${Client.sessionProtocol}`
        );
      }

      const input = yield* decode(request).pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          Client.sessionBodyLimit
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
              status: Client.sessionStatus(error) ?? internalStatus,
            }),
        })
      );
    })
  );
};

const attach = Effect.fnUntraced(function* (socket: Socket.Socket) {
  const pull = yield* Socket.readerBytes(socket);
  const writer = yield* socket.writer;
  yield* Effect.addFinalizer(() =>
    Effect.ignore(writer.write(new Socket.CloseEvent()))
  );

  return { pull, writer };
});

type Pipe = Effect.Success<ReturnType<typeof attach>>;

const pump = Effect.fnUntraced(function* (from: Pipe, to: Pipe) {
  const chunk = 16 * 1024;

  while (true) {
    for (const bytes of yield* from.pull) {
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        yield* to.writer.write(bytes.subarray(offset, offset + chunk));
      }
    }
  }
});

export const relaySession = Effect.fnUntraced(
  function* (
    host: Socket.Socket,
    accept: Effect.Effect<Socket.Socket, Internal>
  ) {
    const downstream = yield* attach(host);
    const upstream = yield* attach(yield* accept);
    yield* Effect.ignore(
      Effect.raceFirst(pump(upstream, downstream), pump(downstream, upstream))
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

const requireToken = (server: "host" | "control plane", listen: Listener) =>
  HttpRouter.middleware((handle) =>
    "socket" in listen
      ? handle
      : Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          Option.match(bearerToken(request.headers), {
            onNone: () =>
              refused(
                `this ${server} takes only a caller with a token, and this request carries none`
              ),
            onSome: (token) =>
              secretKind(token) !== (server === "host" ? "host" : "caller") ||
              callerInConstantTime(listen.callers, token) === undefined
                ? refused(`this ${server} takes no caller with this token`)
                : handle,
          })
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

const nodeServer = (listen: Listener, prepare?: (server: HttpServer) => void) =>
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

            prepare?.(server);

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
  server: "host" | "control plane",
  listen: Listener,
  routes: Layer.Layer<never, E, R>,
  prepare?: (server: HttpServer) => void
) =>
  HttpRouter.serve(
    routes.pipe(
      Layer.provide(versionCheck(server).layer),
      Layer.provide(requireToken(server, listen).layer),
      Layer.provide(refuseBrowsers(server).layer)
    ),
    { disableLogger: true, middleware: journal }
  ).pipe(Layer.provideMerge(nodeServer(listen, prepare)));
