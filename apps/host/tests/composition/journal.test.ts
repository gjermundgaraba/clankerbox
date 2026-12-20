import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Effect, Logger } from "effect";
import { expect } from "vite-plus/test";

import { send, serve } from "./member.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect("a request for no route is the caller's, and logs no error", () =>
    Effect.gen(function* () {
      const errors: string[] = [];

      const logger = Logger.make(({ logLevel }) => {
        if (logLevel === "Error" || logLevel === "Fatal") {
          errors.push(logLevel);
        }
      });

      const { server } = yield* serve({ logger });

      const missing = yield* send(
        server,
        "POST",
        "/members/smolvm/host/noSuchAction"
      );

      const wrongMethod = yield* send(
        server,
        "GET",
        "/members/smolvm/host/readHost"
      );

      expect([missing.status, wrongMethod.status]).toStrictEqual([404, 404]);
      expect(errors).toStrictEqual([]);
    })
  );
});
