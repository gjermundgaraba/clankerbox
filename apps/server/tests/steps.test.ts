import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import { expect } from "vite-plus/test";

import { open } from "../src/platform/sqlite.ts";
import { copyStep } from "../src/steps.ts";
import { copyFacts, copyFlight, facts } from "./chart-rows.ts";

layer(NodeServices.layer)((it) => {
  it.effect(
    "a pending publication cannot take another builder of the same name or a working disk",
    () =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* scratch });

        for (const machine of [
          facts({ owner: "web", instance: "replacement" }),
          facts({ name: "working", instance: "original" }),
        ]) {
          yield* store.insertMachine(
            {
              ...machine,
              desired: "stopped",
              state: "made.settled",
            },
            undefined,
            machine.owner
          );

          const refusal = yield* Effect.flip(
            copyStep(
              store,
              {
                ...copyFacts({
                  machine: machine.name,
                  builderInstance: "original",
                }),
                state: "publishing.sent",
              },
              copyFlight("publish")
            )
          );

          expect(refusal._tag).toBe("Unsendable");
        }
      })
  );
});
