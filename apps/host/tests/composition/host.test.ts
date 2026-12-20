import path from "node:path";

import { mintToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import { expect } from "vite-plus/test";

import { testHost } from "../support.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a host that restarts answers another boot, and holds no operation of the last",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;

        const options = {
          dir,
          controlPlane: { socket: path.join(dir, "offline.sock") },
          token: mintToken("host", "smolvm").token,
        };

        const first = yield* testHost(options);

        yield* first.operations.run({
          id: "op-1",
          boot: first.operations.boot,
          sequence: 1,
          step: {
            _tag: "remove",
            machine: { name: "dev", instance: "1".repeat(32) },
          },
        });
        yield* first.dispose;

        const second = yield* testHost(options);
        const report = yield* second.operations.wait("op-1");

        expect(report.status).toBe("absent");
        expect(report.boot).toBe(second.operations.boot);
        expect(report.boot).not.toBe(first.operations.boot);
      })
  );
});
