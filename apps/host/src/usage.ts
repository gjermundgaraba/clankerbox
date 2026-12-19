import { powerOf } from "@clankerbox/host-contract";
import type { Reading } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import { stateIn } from "./runtime.ts";
import type {
  Held,
  MachineRef,
  MachineState,
  Observed,
  Target,
} from "./runtime.ts";

type Observe<E = never> = (
  machines: readonly Target[]
) => Effect.Effect<Observed, E>;

interface InUse {
  readonly running: readonly MachineRef[];
  readonly unread: readonly MachineRef[];
}

export const inUse = <E>(
  machines: readonly Held[],
  observe: Observe<E>
): Effect.Effect<InUse, E> =>
  Effect.gen(function* () {
    const found = machines.flatMap((held) =>
      held._tag === "found" ? [held.machine] : []
    );

    const read = yield* observe(found);

    const inState = (state: MachineState) =>
      found.filter((machine) => powerOf(stateIn(read, machine)) === state);

    const told = (tag: Exclude<Held["_tag"], "found">) =>
      machines.flatMap((held) => (held._tag === tag ? [held.machine] : []));

    return {
      running: [...told("booting"), ...inState("running")],
      unread: [...told("unread"), ...inState("unknown")],
    };
  });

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
