import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Layer, Redacted } from "effect";
import { expect } from "vite-plus/test";

import { hostLayer } from "../../src/composition/host.ts";
import { Runtime } from "../../src/runtime.ts";

layer(NodeServices.layer)((it) => {
  it.effect(
    "a second host cannot start in the same state directory until runtime cleanup ends",
    () =>
      Effect.gen(function* () {
        const settings = {
          id: "home",
          stateDir: `${yield* scratch}/state`,
          bases: new Map<string, string>(),
        };

        const start = <R>(runtime: Effect.Effect<never, string, R>) =>
          hostLayer(
            settings,
            Layer.effect(Runtime, runtime),
            { socket: "/unused" },
            Redacted.make("unused")
          ).pipe(Layer.launch, Effect.flip);

        const second = start(Effect.fail("second runtime started"));

        const excluded = Effect.map(second, (error) => {
          expect(error).toMatchObject({ _tag: "CannotStart" });
        });

        const first = Effect.gen(function* () {
          yield* excluded;
          yield* Effect.addFinalizer(() => excluded);

          return yield* Effect.fail("first runtime failed");
        });

        expect(yield* start(first)).toBe("first runtime failed");
        expect(yield* second).toBe("second runtime started");
      })
  );
});
