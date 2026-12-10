import type { MachineState } from "@clankerbox/host-contract";
import { loginUser, withClass } from "@gjermundgaraba/clankerbox-sdk";
import type { Machine, TailnetStatus } from "@gjermundgaraba/clankerbox-sdk";
import { Array as Arr, Effect, Result } from "effect";

import type { Interface as Hosts } from "./hosts.ts";
import { desiredOf, machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { identityOf } from "./steps.ts";
import { templateOf } from "./store.ts";

const readBatch = 100;

export const readStates = (
  hosts: Hosts,
  rows: readonly MachineRow[]
): Effect.Effect<ReadonlyMap<string, MachineState>> =>
  Effect.gen(function* () {
    const [kept, undone] = Arr.partition(rows, (found) =>
      found.state === "undone" ? Result.fail(found.name) : Result.succeed(found)
    );

    const answers = yield* Effect.forEach(
      Map.groupBy(kept, ({ host }) => host),
      ([host, onHost]) =>
        Effect.forEach(Arr.chunksOf(onHost, readBatch), (batch) =>
          hosts
            .call(host, (api) =>
              api.readMachines({ machines: batch.map(identityOf) })
            )
            .pipe(Effect.orElseSucceed(() => []))
        ),
      { concurrency: "unbounded" }
    );

    return new Map<string, MachineState>([
      ...undone.map((name) => [name, "missing"] as const),
      ...answers
        .flat()
        .flat()
        .map(({ name, state }) => [name, state] as const),
    ]);
  });

export const stateIn = (
  found: MachineRow,
  states: ReadonlyMap<string, MachineState>
): MachineState => states.get(found.name) ?? "unknown";

export const stateOf = (
  hosts: Hosts,
  found: MachineRow
): Effect.Effect<MachineState> =>
  Effect.map(readStates(hosts, [found]), (states) => stateIn(found, states));

export const phaseShown = (
  found: MachineRow,
  seen: MachineState | undefined
): Machine["phase"] => {
  const phase = machineChart.phaseOf(found.state);

  return seen === "unknown" && phase !== "failed" ? "waiting" : phase;
};

const loginOf = (found: MachineRow, state: MachineState): Machine["ssh"] => {
  const { endpoint, hostKey } = found;

  const runs =
    state === "running" ||
    (state === "unknown" &&
      desiredOf(found) === "running" &&
      machineChart.phaseOf(found.state) === "settled");

  return runs && hostKey !== undefined && endpoint?.host !== undefined
    ? { user: loginUser, host: endpoint.host, port: endpoint.port }
    : undefined;
};

export const machineOf = (
  found: MachineRow,
  seen: MachineState | undefined,
  tailnet: TailnetStatus | undefined
): Machine => {
  const state = seen ?? "unknown";
  const running = state === "running";
  const ssh = loginOf(found, state);
  const template = templateOf(found.source);

  return {
    id: found.name,
    runtime: found.runtime,
    createdAt: found.createdAt,
    base: found.base,
    ...withClass(found),
    state,
    desired: desiredOf(found),
    phase: phaseShown(found, seen),
    ...(found.labels === undefined ? {} : { labels: found.labels }),
    ...(template === undefined ? {} : { template }),
    ...(found.error === undefined ? {} : { error: found.error }),
    boots: found.boots,
    ...(found.unasked === undefined ? {} : { unasked: found.unasked }),
    ...(ssh === undefined ? {} : { ssh }),
    ...(found.hostKey === undefined ? {} : { hostKey: found.hostKey }),
    ...(found.tailnet
      ? { tailnet: (running ? tailnet : undefined) ?? { state: "pending" } }
      : {}),
  };
};
