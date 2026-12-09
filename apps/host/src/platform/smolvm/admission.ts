import { Capacity, formatMib } from "@gjermundgaraba/clankerbox-sdk";
import type { Internal, Reading } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import type { Probe } from "../../machine-ports.ts";
import type { Activation, Observed, Target } from "../../runtime.ts";
import { allotted, inUse } from "../../usage.ts";

export const checkPort = (
  probe: Probe,
  address: string,
  { action, machine }: Activation
): Effect.Effect<void, Capacity | Internal> => {
  const { name, port } = machine;

  if (port === undefined) {
    return Effect.void;
  }

  return Effect.flatMap(probe.free(address, port), (free) =>
    free
      ? Effect.void
      : Effect.fail(
          new Capacity({
            message: `${action} ${name} needs port ${port} on ${address}, which another program on this host holds: free it, then ask again`,
          })
        )
  );
};

export const checkRamBudget = (
  budgetMib: number,
  activation: Activation,
  observe: (machines: readonly Target[]) => Effect.Effect<Observed>,
  heldMib: number
): Effect.Effect<void, Capacity> =>
  Effect.gen(function* () {
    const { running, unread } = yield* inUse(activation.machines, observe);

    const total = [...running, ...unread].reduce(
      (sum, { ramMib }) => sum + ramMib,
      heldMib
    );

    if (total > budgetMib) {
      const { name, ramMib } = activation.machine;
      const free = Math.max(0, budgetMib - (total - ramMib));

      return yield* new Capacity({
        message: `${activation.action} ${name} needs ${formatMib(ramMib)} of RAM, and ${free === 0 ? "none" : formatMib(free)} of the host's ${formatMib(budgetMib)} budget is free`,
      });
    }
  });

export const budgeted = (
  running: Parameters<typeof allotted>[0],
  unread: Parameters<typeof allotted>[1],
  ramBudgetMib: number
): readonly Reading[] =>
  allotted(running, unread).map((row) =>
    row.resource === "ramMib" ? { ...row, limit: ramBudgetMib } : row
  );
