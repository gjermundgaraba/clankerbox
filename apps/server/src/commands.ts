import { sameSizes, sizeRefusal } from "@clankerbox/host-contract/traits";
import {
  Busy,
  Capacity,
  Held,
  CheckFailed,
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
  Machine,
  MachineOperation,
  MachineRefusal,
  StartupHook,
} from "@gjermundgaraba/clankerbox-sdk";
import { Array as Arr } from "effect";

import { applied } from "./chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { machineOf, sameRevision } from "./machine-view.ts";
import { notFound } from "./store.ts";
import type { ProbeResult, Submission } from "./store.ts";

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

  const retry =
    intent === "hold" || intent === "viewer" ? "" : " with a fresh request ID";

  if (active !== undefined) {
    return new Busy({
      id: name,
      operationId: active,
      next: "follow",
      message: `machine ${name} is busy; follow operation ${active} before trying again${retry}`,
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
      next: "inspect",
      message: `machine ${name} is busy (${row.state}); inspect it before trying again${retry}`,
    });
  }

  return row;
};

export interface Checked extends ProbeResult {
  readonly probe: MachineRow;
  readonly held: boolean;
}

type Decision =
  | { readonly probe: MachineRow; readonly held: boolean }
  | { readonly refused: MachineRefusal; readonly row: MachineRow }
  | { readonly satisfied: Machine; readonly row: MachineRow }
  | { readonly next: MachineRow | "removed"; readonly revoke: boolean };

type Change = Exclude<Submission, { command: "create" }>;

const eventOf = (change: Change) => {
  switch (change.command) {
    case "start":
    case "stop": {
      return {
        type: "ask",
        desired: change.command === "start" ? "running" : "stopped",
      } as const;
    }

    case "resize": {
      return { type: change.command, sizes: change.sizes } as const;
    }

    case "delete":
    case "retry": {
      return { type: change.command } as const;
    }
  }
};

const invalid = (
  change: Change,
  row: MachineRow,
  selected: (hook: StartupHook) => boolean,
  checked: Checked | undefined
) => {
  const { name, command } = change;

  if (checked !== undefined && !sameRevision(checked.probe, row)) {
    return new Conflict({
      recorded: true,
      message: `machine ${name} changed during verification; inspect it before trying again with a fresh request ID`,
    });
  }

  if (command === "retry") {
    if (
      !row.prepared ||
      row.desired !== "running" ||
      (row.startup !== undefined && row.startup.reason === undefined)
    ) {
      return new Conflict({
        recorded: true,
        id: name,
        message: `machine ${name} must be running and prepared before retry; start it first, then retry with a fresh request ID`,
      });
    }

    const hook = row.startup?.remaining[0];

    if (hook !== undefined && !selected(hook)) {
      return new Conflict({
        recorded: true,
        id: name,
        message: `restore ${hook} in hooks ${row.hooks}, then stop and start machine ${name} to select it before retrying with a fresh request ID`,
      });
    }
  }

  return command === "resize"
    ? sizeRefusal(row, name, row, change.sizes)
    : undefined;
};

const checkFailed = (name: string, resize: boolean) =>
  new CheckFailed({
    message: `could not verify machine ${name}'s state${resize ? " and sizes" : ""}; check the host and retry with a fresh request ID`,
  });

export const commandOn = (
  change: Change,
  row: MachineRow,
  selected: (hook: StartupHook) => boolean,
  inUse: () => boolean,
  checked?: Checked
): Decision => {
  const refused = invalid(change, row, selected, checked);

  if (refused !== undefined) {
    return { refused, row };
  }

  const { name, command, force } = change;

  const event = eventOf(change);

  const disruptive =
    command === "stop" || command === "resize" || command === "delete";

  const held = disruptive && inUse();
  let current = row;

  if (checked !== undefined) {
    const { read, sizes, unsizable } = checked;

    if (
      read === undefined ||
      (read.seen !== "running" &&
        read.seen !== "stopped" &&
        !(read.seen === "restricted" && command === "stop"))
    ) {
      return { refused: checkFailed(name, command === "resize"), row };
    }

    if (event.type === "resize") {
      if (read.seen === "stopped" && current.prepared) {
        const { next } = applied(
          machineChart,
          current,
          { ...read, type: "read" },
          undefined
        );

        if (next === "removed") {
          throw new Error("a stopped resize probe removed its machine");
        }

        current = next.prepared ? { ...next, prepared: false } : next;
      }

      if (sizes === undefined) {
        return { refused: checkFailed(name, true), row: current };
      }

      if (row.reservedMiB !== undefined || !sameSizes(row, sizes)) {
        current = { ...current, ...sizes, reservedMiB: undefined };
      }

      if (sameSizes(sizes, event.sizes)) {
        return { satisfied: machineOf(current, read.seen), row: current };
      }

      const reason =
        sizeRefusal(current, name, sizes, event.sizes) ?? unsizable;

      if (reason !== undefined) {
        return { refused: reason, row: current };
      }
    } else if (read.seen === "stopped") {
      const ask = applied(machineChart, row, event, undefined).next;

      const settled =
        ask === "removed"
          ? ask
          : applied(machineChart, ask, { ...read, type: "read" }, undefined)
              .next;

      if (settled === "removed" || settled.state !== "made.settled") {
        throw new Error("verified stop did not settle");
      }

      return { satisfied: machineOf(settled, read.seen), row: settled };
    }
  } else if (event.type === "resize" || (command === "stop" && held)) {
    return { probe: row, held };
  }

  if ((held || checked?.held === true) && force !== true) {
    return {
      refused: new Held({
        next: "releaseOrForce",
        message: `machine ${name} is in use; wait for release or use --force with a fresh request ID${command === "delete" ? ". Forced deletion destroys the working disk, even if someone is using it" : ""}`,
      }),
      row: current,
    };
  }

  return {
    next: applied(machineChart, current, event, undefined).next,
    revoke: disruptive && force === true,
  };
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
  const settled = phase === "settled" ? row.desired : undefined;

  if (settled !== undefined && row.error === undefined) {
    return {
      id,
      command,
      status: "succeeded",
      machine: machineOf(row, settled),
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
    machine: machineOf(row, phase === "lost" ? "missing" : settled),
    error:
      error._tag === "Capacity"
        ? new Capacity({ message: error.message, terminal: true })
        : error,
  };
};
