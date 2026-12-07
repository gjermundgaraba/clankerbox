import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Effect, FileSystem } from "effect";

import { suitePorts } from "./port-slot.ts";
import { smolCloud } from "./providers.ts";
import { startHostOver } from "./support.ts";

export const startRentedHost = (dir: string, id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const provider = smolCloud();
    const api = yield* provider.fake(path.join(dir, "api"), undefined);
    const keyFile = path.join(dir, "key");

    yield* fs.writeFileString(keyFile, `${api.key}\n`, { mode: 0o600 });

    const host = yield* startHostOver(
      dir,
      (settings) =>
        provider.layer({ url: api.url, key: api.key, keyFile }, settings),
      {
        id,
        ports: suitePorts.rented,
        bases: new Map([["ubuntu", provider.image]]),
        http: NodeHttpClient.layerNodeHttp,
      }
    );

    return { url: host.url, fake: api.fake };
  });
