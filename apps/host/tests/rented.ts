import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Deferred, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";

import { image } from "../src/platform/boat/boat.ts";
import { fakeBoat } from "./fake-boat.ts";
import { suitePorts } from "./port-slot.ts";
import { startHostOver } from "./support.ts";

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

    const host = yield* startHostOver(dir, () => fake.layer, {
      id: "boat",
      ports: suitePorts.rented,
      bases: new Map([["ubuntu", image]]),
      http,
    });

    return {
      url: host.url,
      fake,
      resumed: Deferred.await(resumed),
      settle: Deferred.succeed(release, undefined),
    };
  });
