import { sizeRefusal } from "@clankerbox/host-contract/traits";
import {
  Busy,
  Capacity,
  Conflict,
  Missing,
  isResting,
  startupHooks,
  Internal,
  HoldLost,
  NotFound,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  HookCommands,
  MachineOperation,
  StartupHook,
} from "@gjermundgaraba/clankerbox-sdk";
import { Array as Arr } from "effect";

import { applied } from "./chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { machineOf } from "./machine-view.ts";
import { notFound } from "./store.ts";
import type { Submission } from "./store.ts";

export const startupFor = (
  commands: HookCommands,
  prior: MachineRow | undefined
): MachineRow["startup"] => {
  const blocked =
    prior?.startup?.remaining[0] === "initialize"
      ? prior.startup.reason
      : undefined;

  const remaining = startupHooks.filter((name) =>
    name === "initialize" && prior !== undefined
      ? blocked !== undefined
      : commands[name] !== undefined
  );

  if (!Arr.isArrayNonEmpty(remaining)) {
    return undefined;
  }

  return blocked === undefined ? { remaining } : { remaining, reason: blocked };
};

export const holdLost = (id: string) =>
  new HoldLost({
    id,
    message: `machine ${id}'s hold is no longer live; check any effects before acquiring again`,
  });

export type Intent = Submission["command"] | "hold" | "viewer";

export const admission = (
  name: string,
  row: MachineRow | undefined,
  active: string | undefined,
  intent: Intent
) => {
  if (row === undefined || row.owner !== undefined) {
    return notFound("machine", name);
  }

  if (
    intent === "viewer" &&
    row.prepared &&
    row.desired === "running" &&
    row.startup !== undefined &&
    row.startup.reason === undefined &&
    (row.state === "made.stepping.startup" || row.state === "made.observing")
  ) {
    return row;
  }

  if (active !== undefined) {
    return new Busy({
      id: name,
      operationId: active,
      message: `machine ${name} is busy; follow operation ${active} before trying again`,
    });
  }

  if (row.state === "undone" && intent !== "delete") {
    return new NotFound({
      id: name,
      message: `machine ${name}'s create failed, so there is no machine ${name}: ${row.error?.message ?? "it ended"}; delete it, or create it again`,
    });
  }

  const stage = machineChart.stageOf(row.state);

  if (
    !isResting(machineChart.phaseOf(row.state)) ||
    stage === "undoing" ||
    (stage === "deleting" && intent !== "delete")
  ) {
    return new Busy({
      id: name,
      message: `machine ${name} is busy (${row.state}); inspect it before trying again`,
    });
  }

  return row;
};

export const commandOn = (
  { name, event }: Exclude<Submission, { command: "create" }>,
  row: MachineRow,
  selected: (hook: StartupHook) => boolean
) => {
  if (event.type === "retry") {
    if (
      !row.prepared ||
      row.desired !== "running" ||
      (row.startup !== undefined && row.startup.reason === undefined)
    ) {
      return new Conflict({
        id: name,
        message: `machine ${name} must be running and prepared before retry; start it first`,
      });
    }

    const hook = row.startup?.remaining[0];

    if (hook !== undefined && !selected(hook)) {
      return new Conflict({
        id: name,
        message: `restore ${hook} in hooks ${row.hooks}, then stop and start machine ${name} to select it before retrying`,
      });
    }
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
    const { error: _error, ...gone } = machineOf(row, "missing");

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
