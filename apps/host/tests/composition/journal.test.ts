import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import { Cause, Effect, Logger, References } from "effect";
import { expect } from "vite-plus/test";

import { testHost as serve } from "../support.ts";

interface Line {
  readonly level: string;
  readonly text: string;
  readonly annotations: string;
}

const recording = () => {
  const lines: Line[] = [];

  const logger = Logger.make(({ logLevel, message, cause, fiber }) => {
    lines.push({
      level: logLevel,
      text: [...[message].flat().map(String), Cause.pretty(cause)].join(" "),
      annotations: JSON.stringify(
        fiber.getRef(References.CurrentLogAnnotations)
      ),
    });
  });

  return { lines, logger };
};

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect("a request for no route is the caller's, and logs no error", () =>
    Effect.gen(function* () {
      const { lines, logger } = recording();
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
      expect(lines.filter(({ level }) => level === "Error")).toStrictEqual([]);
    })
  );
});
