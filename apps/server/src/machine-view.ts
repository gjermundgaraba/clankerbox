import { powerOf } from "@clankerbox/host-contract";
import type { MachineState } from "@clankerbox/host-contract";
import { NotFound, WrongState } from "@gjermundgaraba/clankerbox-sdk";
import type { Machine } from "@gjermundgaraba/clankerbox-sdk";
import { Array as Arr, Effect, Result } from "effect";

import { probeConcurrency } from "./hosts.ts";
import type { Interface as Hosts } from "./hosts.ts";
import { desiredOf, machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { identityOf } from "./steps.ts";
import { originOf } from "./store.ts";

const readBatch = 100;

export const readOn = (
  hosts: Hosts,
  host: string,
  rows: readonly MachineRow[],
  sweepId = 0
) =>
  Effect.map(
    Effect.forEach(Arr.chunksOf(rows, readBatch), (batch) =>
      hosts
        .call(host, (api) =>
          api.readMachines({
            machines: Arr.rotate(batch, sweepId).map(identityOf),
          })
        )
        .pipe(Effect.orElseSucceed(() => []))
    ),
    (answers) => answers.flat().map(({ name, state }) => [name, state] as const)
  );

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
      ([host, onHost]) => readOn(hosts, host, onHost),
      { concurrency: probeConcurrency }
    );

    return new Map<string, MachineState>([
      ...undone.map((name) => [name, "missing"] as const),
      ...answers.flat(),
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

export const createUndone = ({ name, error }: MachineRow) =>
  new NotFound({
    id: name,
    message: `machine ${name}'s create failed, so there is no machine ${name}: ${error?.message ?? "it ended"}; delete it, or create it again`,
  });

export const restricted = (name: string) =>
  new WrongState({
    machine: name,
    state: "running",
    message: `${name} is running but the host could not confirm guest isolation. Check the provider, stop the machine or delete it.`,
  });

const condition = (
  found: MachineRow,
  seen: MachineState | undefined
): Pick<Machine, "phase" | "error"> => {
  const phase = machineChart.phaseOf(found.state);

  if (phase === "settled" && seen === "missing") {
    return { phase: "lost" };
  }

  if (
    phase === "settled" &&
    (seen === "running" || seen === "stopped") &&
    found.desired !== seen
  ) {
    return {
      phase: "failed",
      error: new WrongState({
        machine: found.name,
        state: seen,
        message:
          seen === "running"
            ? `${found.name} is running unexpectedly. Start it to keep it running or release holds to let it stop`
            : `${found.name} stopped unexpectedly. Start it to use the same disk, then check which processes survived`,
      }),
    };
  }

  if (phase === "settled" && seen === "restricted") {
    return { phase: "failed", error: restricted(found.name) };
  }

  if (phase === "settled" && found.error !== undefined) {
    return seen === "running"
      ? { phase: "failed", error: found.error }
      : { phase: "failed" };
  }

  return {
    phase: seen === "unknown" && phase !== "failed" ? "waiting" : phase,
    ...(found.error === undefined ? {} : { error: found.error }),
  };
};

const startupOf = (
  { startup, prepared, state, desired, error }: MachineRow,
  seen: MachineState | undefined
): Pick<Machine, "startup"> => {
  const stage = machineChart.stageOf(state);

  if (stage !== "made" && stage !== "making") {
    return {};
  }

  if (startup !== undefined) {
    const {
      remaining: [hook],
      reason,
    } = startup;

    return {
      startup:
        reason === undefined
          ? { _tag: "pending", hook }
          : { _tag: "notReady", hook, reason },
    };
  }

  return seen === "running" &&
    error === undefined &&
    desired === "running" &&
    prepared &&
    machineChart.phaseOf(state) === "settled"
    ? { startup: { _tag: "ready" } }
    : {};
};

export const machineOf = (found: MachineRow, seen?: MachineState): Machine => ({
  id: found.name,
  runtime: found.runtime,
  createdAt: found.createdAt,
  platform: found.platform,
  origin: originOf(found.source),
  cpu: found.cpu,
  memoryMiB: found.memoryMiB,
  diskGiB: found.diskGiB,
  state: powerOf(seen ?? "unknown"),
  desired: desiredOf(found),
  ...condition(found, seen),
  ...startupOf(found, seen),
  ...(found.hooks === undefined ? {} : { hooks: found.hooks }),
  ...(found.labels === undefined ? {} : { labels: found.labels }),
  boots: found.boots,
  ...(found.unasked === undefined ? {} : { unasked: found.unasked }),
});

export const sameRevision = (
  before: Pick<MachineRow, "revision" | "instance">,
  current: MachineRow
) =>
  before.instance === current.instance && before.revision === current.revision;

export const observedMachine = (
  before: MachineRow,
  seen: MachineState,
  current: MachineRow
) => machineOf(current, sameRevision(before, current) ? seen : "unknown");
