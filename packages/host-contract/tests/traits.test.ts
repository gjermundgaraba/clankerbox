import { describe, it } from "@effect/vitest";
import { sizeClasses } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";

import {
  restoreRefusal,
  runningCopyRefusal,
  RuntimeTraits,
  sizeRefusal,
} from "../src/traits.ts";

const Sizes = Schema.Struct({
  cpu: Schema.Literals([1, 2, 4, 8, 16]),
  ramMib: Schema.Literals([2048, 4096, 8192, 16_384, 32_768]),
  diskGib: Schema.Literals([10, 80, 149, 251]),
});

const Asked = Schema.Union([
  Sizes,
  ...Object.values(sizeClasses).map(({ cpu, ramMib, diskGib }) =>
    Schema.Struct({
      cpu: Schema.Literal(cpu),
      ramMib: Schema.Literal(ramMib),
      diskGib: Schema.Literal(diskGib),
    })
  ),
]);

describe("sizeRefusal", () => {
  it.effect.prop(
    "a size is taken only when it is a size class its host offers, with at least the machine's RAM and disk and any vCPUs",
    { traits: RuntimeTraits, from: Sizes, to: Asked },
    ({ traits, from, to }) =>
      Effect.sync(() => {
        const refusal = sizeRefusal(traits, "dev", from, to);

        const taken =
          Object.entries(sizeClasses).some(
            ([name, sizes]) =>
              sizes.cpu === to.cpu &&
              sizes.ramMib === to.ramMib &&
              sizes.diskGib === to.diskGib &&
              traits.sizes.some((offered) => offered === name)
          ) &&
          to.ramMib >= from.ramMib &&
          to.diskGib >= from.diskGib;

        expect(refusal?._tag).toBe(taken ? undefined : "Unsizable");

        if (refusal !== undefined) {
          expect(refusal.message).toContain("dev");
        }
      })
  );
});

describe("runningCopyRefusal and restoreRefusal", () => {
  const Pin = Schema.UndefinedOr(
    Schema.Literals(["smolvm 1 linux-x64", "smolvm 2 linux-x64"])
  );

  const Of = Schema.Union([
    Schema.Struct({ copyOf: Schema.Literals(["running", "stopped"]) }),
    Schema.Struct({ restore: Schema.Literal(true) }),
  ]);

  it.effect.prop(
    "what was made under one pin is refused under any other, naming both, and taken under its own, while a stopped machine copies and a checkpoint with no pin restores under any",
    { of: Of, under: Pin, runs: Pin },
    ({ of, under, runs }) =>
      Effect.sync(() => {
        const refusal =
          "copyOf" in of
            ? runningCopyRefusal("dev", of.copyOf, under, runs)
            : restoreRefusal("dev", under, runs);

        const taken =
          under === runs ||
          ("copyOf" in of ? of.copyOf === "stopped" : under === undefined);

        if (taken) {
          expect(refusal).toBeUndefined();
        } else {
          expect(refusal?._tag).toBe("PinMismatch");
          expect(refusal?.message).toContain("dev");
          expect(refusal?.message).toContain(
            `this host runs ${runs ?? "no pin"}`
          );

          if (under !== undefined) {
            expect(refusal?.message).toContain(under);
          }
        }
      })
  );
});
