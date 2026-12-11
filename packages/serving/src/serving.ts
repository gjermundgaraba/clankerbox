import { Server as HttpServer } from "node:http";
import { Server as HttpsServer } from "node:https";
import type { Socket } from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  describeFileError,
  Internal,
  Invalid,
  isTailnetOrLoopback,
  release,
  version,
  versionHeader,
} from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";
import {
  Headers,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { callerInConstantTime, CurrentCaller } from "./callers.ts";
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

const tailnetOrLoopbackRule =
  "a tailnet address (100.64.0.0/10, fd7a:115c:a1e0::/48) or a loopback address";

export const listenRefusal = (
  address: string,
  guarded: Readonly<Record<string, boolean>>
): string | undefined => {
  if (isTailnetOrLoopback(address)) {
    return undefined;
  }

  const lacking = Object.entries(guarded)
    .filter(([, set]) => !set)
    .map(([name]) => name);

  return lacking.length === 0
    ? undefined
    : `listen.address ${address} is not ${tailnetOrLoopbackRule}, so it needs ${lacking.join(" and ")} set too: without them anyone who reaches it can act on every machine, and tokens would cross the network in the clear`;
};

export interface Tls {
  readonly cert: string;
  readonly key: string;
}

export const TlsFiles = Schema.Struct({
  cert: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
});

export const readTls = (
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

class ClosingHttp extends HttpServer {
  override close(callback?: (error?: Error) => void) {
    super.close(callback);
    this.closeAllConnections();

    return this;
  }
}

class ClosingHttps extends HttpsServer {
  readonly sockets = new Set<Socket>();

  constructor(options: { readonly cert: string; readonly key: string }) {
    super(options);
    this.on("connection", (socket: Socket) => {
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

const requireToken = (
  server: string,
  callers: Effect.Effect<readonly Caller[]> | undefined
) =>
  HttpRouter.middleware((handle) =>
    callers === undefined
      ? handle
      : Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          Option.match(bearerToken(request.headers), {
            onNone: () =>
              refused(
                `this ${server} takes only a caller with a token, and this request carries none`
              ),
            onSome: (token) =>
              Effect.flatMap(callers, (taken) => {
                const caller = callerInConstantTime(taken, token);

                return caller === undefined
                  ? refused(`this ${server} takes no caller with this token`)
                  : Effect.provideService(handle, CurrentCaller, caller);
              }),
          })
        )
  );

export const serve = <E, R>(
  server: string,
  callers: Effect.Effect<readonly Caller[]> | undefined,
  routes: Layer.Layer<never, E, R>
) =>
  HttpRouter.serve(
    routes.pipe(
      Layer.provide(versionCheck(server).layer),
      Layer.provide(requireToken(server, callers).layer),
      Layer.provide(refuseBrowsers(server).layer)
    ),
    { disableLogger: true, middleware: journal }
  );

export const nodeServer = (
  {
    listen,
    tls,
  }: {
    readonly listen: { readonly address: string; readonly port: number };
    readonly tls?: Tls | undefined;
  },
  prepare: (server: HttpServer) => void = () => undefined
) =>
  Layer.catchTag(
    NodeHttpServer.layer(
      () => {
        const server = closingServer(tls);
        prepare(server);

        return server;
      },
      {
        host: listen.address,
        port: listen.port,
        disablePreemptiveShutdown: true,
      }
    ),
    "ServeError",
    (error) =>
      Layer.effectContext(
        Effect.fail(
          new Internal({
            message: `couldn't listen on ${listen.address}:${listen.port}: ${String(error.cause)}`,
          })
        )
      )
  );

export type ServerLayer = ReturnType<typeof nodeServer>;
