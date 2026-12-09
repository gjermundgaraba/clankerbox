import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Server as HttpServer } from "node:http";
import { Server as HttpsServer } from "node:https";
import type { Socket } from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  callerNameRefusal,
  describeFileError,
  Internal,
  Invalid,
  isTailnetOrLoopback,
  release,
  secretKind,
  tokenPrefix,
  version,
  versionHeader,
} from "@gjermundgaraba/clankerbox-sdk";
import type { TokenKind } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import {
  Headers,
  HttpMiddleware,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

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

export interface Caller {
  readonly name: string;
  readonly hash: Uint8Array;
}

const sha256Hex = /^[0-9a-f]{64}$/u;

export const hashToken = (token: string): Uint8Array =>
  createHash("sha256").update(token, "utf8").digest();

export const mintToken = (kind: TokenKind, name: string) => {
  const token = `${tokenPrefix[kind]}${randomBytes(32).toString("hex")}`;
  const hash = hashToken(token);

  return {
    token: Redacted.make(token),
    hash,
    line: `${name} ${Buffer.from(hash).toString("hex")}`,
  };
};

export const parseCallers = (
  path: string,
  text: string
): Effect.Effect<readonly Caller[], Invalid> =>
  Effect.gen(function* () {
    const callers: Caller[] = [];
    const lines = text.replaceAll("\r\n", "\n").split("\n");

    for (const [index, raw] of lines.entries()) {
      const line = raw.trim();

      if (line === "" || line.startsWith("#")) {
        continue;
      }

      const refuse = (why: string) =>
        new Invalid({
          message: `callers ${path}, line ${index + 1}: ${why}`,
          file: path,
        });

      const [name, hash, ...rest] = line.split(/\s+/u);

      if (name === undefined || hash === undefined || rest.length > 0) {
        return yield* refuse(
          "each line is `<name> <sha256 of the token, hex>`: make one with `clankerbox-server token add <name>`"
        );
      }

      const misnamed = callerNameRefusal(name);

      if (misnamed !== undefined) {
        return yield* refuse(misnamed);
      }

      if (secretKind(hash) === "caller" || secretKind(hash) === "host") {
        return yield* refuse(
          `${name}'s line holds a token, not its SHA-256; the file holds each token's SHA-256, never the token: make the line with \`clankerbox-server token add <name> --callers\``
        );
      }

      if (!sha256Hex.test(hash)) {
        return yield* refuse(
          `${name}'s hash is not 64 lowercase hex digits; the file holds each token's SHA-256, never the token`
        );
      }

      if (callers.some((caller) => caller.name === name)) {
        return yield* refuse(`${name} is named twice`);
      }

      const bytes = Buffer.from(hash, "hex");

      if (callers.some((caller) => Buffer.compare(caller.hash, bytes) === 0)) {
        return yield* refuse(`${name}'s hash is another caller's too`);
      }

      callers.push({ name, hash: bytes });
    }

    return callers;
  });

export const readCallers = (
  path: string
): Effect.Effect<readonly Caller[], Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const text = yield* fs.readFileString(path).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `couldn't read callers ${path}: ${describeFileError(error)}`,
            file: path,
          })
      )
    );

    const callers = yield* parseCallers(path, text);

    if (callers.length === 0) {
      return yield* new Invalid({
        message: `callers ${path} names no caller, so it would refuse everyone: add one with \`clankerbox-server token add <name>\``,
        file: path,
      });
    }

    return callers;
  });

export const callerInConstantTime = (
  callers: readonly Caller[],
  token: string
): Caller | undefined => {
  const presented = hashToken(token);
  let found: Caller | undefined;

  for (const caller of callers) {
    if (timingSafeEqual(presented, caller.hash) && found === undefined) {
      found = caller;
    }
  }

  return found;
};

const bearer = /^Bearer[ \t]+(?<token>\S+)[ \t]*$/iu;

const bearerToken = (headers: Headers.Headers): Option.Option<string> =>
  Option.flatMap(Headers.get(headers, "authorization"), (value) =>
    Option.fromNullishOr(bearer.exec(value)?.groups?.["token"])
  );

export const CurrentCaller = Context.Reference<Caller | undefined>(
  "@clankerbox/host-contract/serving/CurrentCaller",
  { defaultValue: () => undefined }
);

const encodeUnauthenticated = Schema.encodeSync(Action.Unauthenticated);

const refused = (message: string) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      encodeUnauthenticated(new Action.Unauthenticated({ message })),
      { status: 401, headers: { "www-authenticate": "Bearer" } }
    )
  );

export const requireToken = (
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
