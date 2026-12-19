import { powerOf } from "@clankerbox/host-contract";
import type { Reading } from "@gjermundgaraba/clankerbox-sdk";

import { stateIn } from "./runtime.ts";
import type { Held, MachineRef, Observed } from "./runtime.ts";

export const inUse = ({ peers, booting }: Held, states: Observed) => {
  const running = [...booting];
  const unread: MachineRef[] = [];

  for (const machine of peers) {
    const state = powerOf(stateIn(states, machine));

    if (state === "running") {
      running.push(machine);
    } else if (state === "unknown") {
      unread.push(machine);
    }
  }

  return { running, unread };
};

export const allotted = (
  running: ReadonlyArray<Pick<MachineRef, "cpu" | "memoryMiB">>,
  unread: ReadonlyArray<Pick<MachineRef, "name">>
): readonly Reading[] =>
  (["cpu", "memoryMiB"] as const).map((resource): Reading =>
    unread.length > 0
      ? { resource, unread: unread.map(({ name }) => name) }
      : {
          resource,
          used: running.reduce((sum, machine) => sum + machine[resource], 0),
        }
  );
