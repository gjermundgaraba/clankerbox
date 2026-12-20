import { Agent } from "node:http";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { Agent as HttpsAgent } from "node:https";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Effect, Queue, Option } from "effect";
import { HttpClient, HttpClientError } from "effect/http";

export const lanes = {
  read: 8,
  session: 16,
  wait: 32,
  change: 8,
  watch: 8,
} as const;

export const limit = Object.values(lanes).reduce<number>(
  (total, size) => total + size,
  0
);

export type Clients = Record<keyof typeof lanes, HttpClient.HttpClient>;

const open = (
  session: ClientHttp2Session,
  target: string,
  valid: () => boolean,
  credits: Queue.Queue<undefined>,
  durable: boolean
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (durable) {
        yield* restore(Queue.take(credits));
      } else if (Option.isNone(yield* Queue.poll(credits))) {
        return yield* Effect.fail("busy" as const);
      }

      const release = () => {
        Queue.offerUnsafe(credits, undefined);
      };

      const stream = yield* Effect.try({
        try: () => {
          if (
            !valid() ||
            session.destroyed ||
            session.closed ||
            (session.remoteSettings.maxConcurrentStreams ?? 0) < limit
          ) {
            throw new Error("link unavailable");
          }

          return session.request(
            { ":method": "CONNECT", ":authority": target },
            { endStream: false }
          );
        },
        catch: () => "closed" as const,
      }).pipe(Effect.onError(() => Effect.sync(release)));

      stream.once("close", release);

      const accepted = Effect.callback<undefined, "closed">((resume) => {
        const failed = () => {
          resume(Effect.fail("closed"));
        };

        stream.on("error", failed);
        stream.once("close", failed);
        stream.once("response", (headers) => {
          if (headers[":status"] === 200 && valid()) {
            resume(Effect.undefined);
          } else {
            failed();
          }
        });
      });

      yield* restore(accepted).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            stream.destroy();
          })
        )
      );

      return stream;
    })
  );

const transport = (stream: ClientHttp2Stream, valid: () => boolean) => {
  const http = new Agent({ keepAlive: false });
  const https = new HttpsAgent({ keepAlive: false });

  const create = () => {
    if (!valid()) {
      stream.destroy();
    }

    return stream;
  };

  http.createConnection = create;
  https.createConnection = create;

  return Effect.provideService(
    NodeHttpClient.makeNodeHttp,
    NodeHttpClient.HttpAgent,
    { http, https }
  );
};

export const clients = Effect.fnUntraced(function* (
  session: ClientHttp2Session,
  target: string,
  valid: () => boolean
) {
  const make = Effect.fnUntraced(function* (lane: keyof typeof lanes) {
    const size = lanes[lane];
    const credits = yield* Queue.bounded<undefined>(size);
    yield* Queue.offerAll(
      credits,
      Array.from({ length: size }, () => undefined)
    );

    const connect = open(
      session,
      target,
      valid,
      credits,
      lane !== "read" && lane !== "session"
    );

    return HttpClient.makeWith<
      never,
      never,
      HttpClientError.HttpClientError,
      never
    >(
      (prepare) =>
        Effect.flatMap(prepare, (request) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const stream = yield* restore(connect).pipe(
                Effect.mapError(
                  (cause) =>
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request,
                        cause,
                      }),
                    })
                )
              );

              const http = yield* transport(stream, valid);

              return yield* restore(http.execute(request)).pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    stream.destroy();
                  })
                )
              );
            })
          )
        ),
      Effect.succeed
    );
  });

  return {
    read: yield* make("read"),
    session: yield* make("session"),
    wait: yield* make("wait"),
    change: yield* make("change"),
    watch: yield* make("watch"),
  } satisfies Clients;
});
