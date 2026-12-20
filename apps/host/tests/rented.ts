import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Deferred, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";

import { unbound } from "./composition/member.ts";
import { fakeBoat, image } from "./fake-boat.ts";
import { hostConfig } from "./support.ts";

export const startBoatHost = (dir: string) =>
  Effect.gen(function* () {
    const fake = yield* fakeBoat({ dir });
    const resumed = yield* Deferred.make<undefined>();
    const release = yield* Deferred.make<undefined>();

    const http = Layer.effect(
      HttpClient.HttpClient,
      Effect.map(HttpClient.HttpClient, (client) =>
        HttpClient.transform(client, (response, request) =>
          request.url.endsWith("/resume")
            ? Effect.tap(response, () =>
                Effect.andThen(
                  Deferred.succeed(resumed, undefined),
                  Deferred.await(release)
                )
              )
            : response
        )
      )
    ).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));

    const host = yield* unbound(
      hostConfig(dir, "boat", new Map([["ubuntu", image]])),
      fake.layer.pipe(Layer.provide(http))
    );

    return {
      ...host,
      fake,
      resumed: Deferred.await(resumed),
      settle: Deferred.succeed(release, undefined),
    };
  });
