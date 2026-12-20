import { Agent } from "node:http";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import { Agent as HttpsAgent } from "node:https";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Effect } from "effect";
import { HttpClient, HttpClientError } from "effect/http";

const sessions = 16;
export const waits = 32;
export const changes = 8;
export const limit = 64;

const slots = (size: number, queue = 0) => {
  const waiting = new Set<() => void>();
  let free = size;

  const release = () => {
    const waitingCall = waiting.values().next().value;

    if (waitingCall === undefined) {
      free += 1;
    } else {
      waiting.delete(waitingCall);
      waitingCall();
    }
  };

  return Effect.callback<() => void, "busy">((resume) => {
    const admit = () => {
      resume(Effect.succeed(release));
    };

    if (free > 0) {
      free -= 1;
      admit();
    } else if (waiting.size >= queue) {
      resume(Effect.fail("busy"));
    } else {
      waiting.add(admit);

      return Effect.sync(() => {
        waiting.delete(admit);
      });
    }

    return Effect.void;
  });
};

const open = (
  session: ClientHttp2Session,
  target: string,
  valid: () => boolean
) => {
  const sessionSlots = slots(sessions);
  const waitSlots = slots(waits, waits);
  const changeSlots = slots(changes, changes);
  const calls = slots(limit - sessions - waits - changes);

  return (url: string) => {
    const ordinary = url.endsWith("Operation") ? changeSlots : calls;
    const action = url.endsWith("/waitOperation") ? waitSlots : ordinary;

    const permit = url.endsWith("/session") ? sessionSlots : action;

    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const release = yield* restore(permit);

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
  };
};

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

export const client = (
  session: ClientHttp2Session,
  target: string,
  valid: () => boolean
) => {
  const connect = open(session, target, valid);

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
            const stream = yield* restore(connect(request.url)).pipe(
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
};
