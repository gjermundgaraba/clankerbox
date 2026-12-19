import { Capacity, formatMib } from "@gjermundgaraba/clankerbox-sdk";
import type { Reading } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import type { Activation, Observed, Ref } from "../../runtime.ts";
import { allotted, inUse } from "../../usage.ts";

export const checkRamBudget = (
  budgetMib: number,
  activation: Activation,
  observe: (machines: readonly Ref[]) => Effect.Effect<Observed>,
  heldMib: number
): Effect.Effect<void, Capacity> =>
  Effect.gen(function* () {
    const { running, unread } = inUse(
      activation.held,
      yield* observe(activation.held.peers)
    );

    const total = [...running, ...unread].reduce(
      (sum, { memoryMiB }) => sum + memoryMiB,
      heldMib
    );

    if (total > budgetMib) {
      const { name, memoryMiB } = activation.machine;
      const free = Math.max(0, budgetMib - (total - memoryMiB));

      return yield* new Capacity({
        message: `${activation.action} ${name} needs ${formatMib(memoryMiB)} of RAM, and ${free === 0 ? "none" : formatMib(free)} of the host's ${formatMib(budgetMib)} budget is free`,
      });
    }
  });

export const budgeted = (
  running: Parameters<typeof allotted>[0],
  unread: Parameters<typeof allotted>[1],
  ramBudgetMib: number
): readonly Reading[] =>
  allotted(running, unread).map((row) =>
    row.resource === "memoryMiB" ? { ...row, limit: ramBudgetMib } : row
  );
