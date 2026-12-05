import { Effect, Option, Schema } from "effect";
import {
  Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { Invalid } from "./errors.ts";

const encodeInvalid = Schema.encodeSync(Invalid);

export const refuseBrowsers = (server: string) =>
  HttpRouter.middleware((handle) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Option.match(Headers.get(request.headers, "origin"), {
        onNone: () => handle,
        onSome: (sent) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              encodeInvalid(
                new Invalid({
                  message: `this ${server} takes no request that carries Origin, as a browser's does, and this one carries ${sent}: a proxy in front of it must not add Origin`,
                })
              ),
              { status: 400 }
            )
          ),
      })
    )
  );
