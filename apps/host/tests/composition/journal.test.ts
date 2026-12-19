import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Logger } from "effect";
import { expect } from "vite-plus/test";

import { testHost as serve } from "../support.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect("a request for no route is the caller's, and logs no error", () =>
    Effect.gen(function* () {
      const errors: string[] = [];

      const logger = Logger.make(({ logLevel }) => {
        if (logLevel === "Error" || logLevel === "Fatal") {
          errors.push(logLevel);
        }
      });

      const { url } = yield* serve({ logger });

      const statuses = yield* Effect.promise(
        async () =>
          await Promise.all(
            [
              { path: "/members/smolvm/host/noSuchAction", method: "POST" },
              { path: "/members/smolvm/host/readHost", method: "GET" },
            ].map(async ({ path, method }) => {
              const response = await fetch(`${url}${path}`, {
                method,
                headers: { [versionHeader]: version },
              });

              return response.status;
            })
          )
      );

      expect(statuses).toStrictEqual([404, 404]);
      expect(errors).toStrictEqual([]);
    })
  );
});
