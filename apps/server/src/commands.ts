import { sizeRefusal } from "@clankerbox/host-contract/traits";
import {
  Busy,
  Capacity,
  Missing,
  isResting,
  Internal,
  NotFound,
} from "@gjermundgaraba/clankerbox-sdk";
import type { MachineOperation } from "@gjermundgaraba/clankerbox-sdk";

import { applied } from "./chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { machineOf } from "./machine-view.ts";
import { notFound } from "./store.ts";
import type { Submission } from "./store.ts";

export const commandOn = (
  { name, event }: Exclude<Submission, { command: "create" }>,
  row: MachineRow | undefined,
  active: string | undefined
) => {
  if (row === undefined || row.owner !== undefined) {
    return notFound("machine", name);
  }

  if (active !== undefined) {
    return new Busy({
      id: name,
      operationId: active,
      message: `machine ${name} is busy; follow operation ${active} before trying again`,
    });
  }

  if (row.state === "undone" && event.type !== "delete") {
    return new NotFound({
      id: name,
      message: `machine ${name}'s create failed, so there is no machine ${name}: ${row.error?.message ?? "it ended"}; delete it, or create it again`,
    });
  }

  const stage = machineChart.stageOf(row.state);

  if (
    !isResting(machineChart.phaseOf(row.state)) ||
    stage === "undoing" ||
    (stage === "deleting" && event.type !== "delete")
  ) {
    return new Busy({
      id: name,
      message: `machine ${name} is busy (${row.state}); inspect it before trying again`,
    });
  }

  if (event.type === "resize") {
    const refusal = sizeRefusal(row, name, row, event.sizes);

    if (refusal !== undefined) {
      return refusal;
    }
  }

  return applied(machineChart, row, event, undefined).next;
};

export const outcomeOf = (
  id: string,
  command: MachineOperation["command"],
  row: MachineRow,
  removed: boolean
): MachineOperation => {
  if (removed) {
    const { error: _error, ssh: _ssh, ...gone } = machineOf(row, "missing");

    return {
      id,
      command,
      status: "succeeded",
      machine: { ...gone, phase: "settled", desired: "deleted" },
    };
  }

  const phase = machineChart.phaseOf(row.state);

  if (phase === "settled") {
    return {
      id,
      command,
      status: "succeeded",
      machine: machineOf(row, row.desired),
    };
  }

  if (!isResting(phase)) {
    return { id, command, status: "pending", machine: machineOf(row) };
  }

  const error =
    phase === "lost"
      ? new Missing({
          message: `machine ${row.name} is missing from the ${row.runtime} runtime; delete it`,
          machine: row.name,
        })
      : (row.error ??
        new Internal({
          message: `machine ${row.name} failed without a reason`,
        }));

  return {
    id,
    command,
    status: "failed",
    machine: machineOf(row, phase === "lost" ? "missing" : undefined),
    error:
      error._tag === "Capacity"
        ? new Capacity({ message: error.message, terminal: true })
        : error,
  };
};
