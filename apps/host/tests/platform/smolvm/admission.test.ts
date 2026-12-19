import { it } from "@effect/vitest";
import { Machine as MachineResource } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";

import { checkRamBudget } from "../../../src/platform/smolvm/admission.ts";
import { Handle } from "../../../src/runtime.ts";
import type { MachineState, Sized } from "../../../src/runtime.ts";

const Ram = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 }));

const Machine = Schema.Struct({
  memoryMiB: Ram,
  state: Schema.Literals([...MachineResource.fields.state.literals, "booting"]),
});

const ref = (index: number, memoryMiB: number): Sized => ({
  name: `m${index}`,
  instance: index.toString(16).padStart(32, "0"),
  handle: Handle.make(`m${index}-vm`),
  cpu: 1,
  memoryMiB,
  diskGiB: 10,
});

const admits = (
  target: number,
  others: ReadonlyArray<typeof Machine.Type>,
  budgetMib: number,
  heldMib = 0
) => {
  const machine = ref(0, target);
  const peers: Sized[] = [];
  const booting = [machine];
  const states = new Map<string, MachineState>();

  for (const [index, { memoryMiB, state }] of others.entries()) {
    const other = ref(index + 1, memoryMiB);

    if (state === "booting") {
      booting.push(other);
    } else {
      peers.push(other);
      states.set(other.name, state);
    }
  }

  return Effect.isSuccess(
    checkRamBudget(
      budgetMib,
      { action: "startMachine", machine, held: { peers, booting } },
      () => Effect.succeed(states),
      heldMib
    )
  );
};

const Budget = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 262_144 })
);

it.effect.prop(
  "alone, a boot is refused exactly when its own RAM passes the budget",
  { target: Ram, budget: Budget },
  ({ target, budget }) =>
    Effect.gen(function* () {
      expect(yield* admits(target, [], budget)).toBe(target <= budget);
    })
);

it.effect.prop(
  "another machine that boots, runs, or can't be read adds its RAM; one stopped or missing adds none",
  {
    target: Ram,
    others: Schema.Array(Machine),
    extra: Machine,
    budget: Budget,
  },
  ({ target, others, extra, budget }) =>
    Effect.gen(function* () {
      const counts =
        extra.state === "booting" ||
        extra.state === "running" ||
        extra.state === "unknown";

      const before = yield* admits(target, others, budget);

      const after = yield* admits(
        target,
        [...others, extra],
        budget + (counts ? extra.memoryMiB : 0)
      );

      expect(after).toBe(before);
    })
);

it.effect.prop(
  "an image seed build does not take a machine's share of the budget",
  {
    target: Ram,
    held: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_536 })),
    budget: Budget,
  },
  ({ target, held, budget }) =>
    Effect.gen(function* () {
      expect(yield* admits(target, [], budget, held)).toBe(
        target + held <= budget
      );
    })
);
