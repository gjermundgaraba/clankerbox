import { describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";

import { RuntimeTraits, sizeRefusal } from "../src/traits.ts";

const Sizes = Schema.Struct({
  cpu: Schema.Literals([1, 2, 4, 8, 16]),
  memoryMiB: Schema.Literals([2048, 4096, 8192, 16_384, 32_768]),
  diskGiB: Schema.Literals([10, 80, 149, 251]),
});

describe("sizeRefusal", () => {
  it.effect.prop(
    "accepts growth and rejects shrinking any resource",
    { traits: RuntimeTraits, from: Sizes, to: Sizes },
    ({ traits, from, to }) =>
      Effect.sync(() => {
        const refusal = sizeRefusal(traits, "dev", from, to);

        const taken = (["cpu", "memoryMiB", "diskGiB"] as const).every(
          (key) => to[key] >= from[key]
        );

        expect(refusal?._tag).toBe(taken ? undefined : "Unsizable");

        if (refusal !== undefined) {
          expect(refusal.message).toContain("dev");
        }
      })
  );
});
