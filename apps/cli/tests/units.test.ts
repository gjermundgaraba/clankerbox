import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import type { StubServer } from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import { Effect, Schema } from "effect";
import { afterEach, expect } from "vite-plus/test";

import { parseSeconds } from "../src/units.ts";
import { cleanup, cli, serverIn, writeConfig } from "./support.ts";

const stubs: StubServer[] = [];

const server = serverIn(stubs);

const upTo = (maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }));

layer(NodeServices.layer)((it) => {
  afterEach(async () => {
    await cleanup(stubs);
  });

  it.effect(
    "--timeout takes a duration with its units in order, and refuses a bare number or none of it",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const config = yield* writeConfig(dir);
        const stub = server();

        for (const [duration, why] of [
          [
            "90",
            "isn't a duration: write it in d, h, m and s, such as 90s or 1h30m",
          ],
          [
            "30m1h",
            "isn't a duration: write it in d, h, m and s, such as 90s or 1h30m",
          ],
          ["0s", "is out of range: write at least 1s"],
          ["99999999999999999999s", "is out of range: write at least 1s"],
        ] as const) {
          const { code, stderr } = yield* cli(
            ["start", "dev", "--timeout", duration, "--config", config],
            { server: stub }
          );

          expect(code, duration).toBe(1);
          expect(stderr, duration).toBe(
            `clankerbox: Invalid: --timeout "${duration}" ${why}`
          );
        }

        expect(stub.calls).toStrictEqual([]);
      })
  );

  it.effect.prop(
    "parses combined durations in seconds",
    [upTo(10_000), upTo(23), upTo(59), upTo(59)],
    ([d, h, m, s]) =>
      Effect.gen(function* () {
        const text = `${d}d${h}h${m}m${s}s`;
        expect(yield* parseSeconds("--timeout", text)).toBe(
          d * 86_400 + h * 3600 + m * 60 + s
        );
      })
  );
});
