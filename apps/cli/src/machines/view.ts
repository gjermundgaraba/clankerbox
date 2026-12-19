import {
  Machine,
  scriptFailed,
  stateLabel,
} from "@gjermundgaraba/clankerbox-sdk";
import type { DateTime } from "effect";
import { Match, Schema } from "effect";

import { errorText, pairsText } from "../command.ts";
import { resourceColumns } from "../resources.ts";
import type { Columns } from "../resources.ts";

const summary = ({ startup }: Machine): string =>
  startup === undefined
    ? "-"
    : Match.valueTags(startup, {
        pending: ({ hook }) => `Pending: ${hook}`,
        ready: () => "Ready",
        notReady: ({ hook, reason }) =>
          `Not ready: ${scriptFailed(hook, reason).message}.`,
      });

export const startupText = (machine: Machine): string => {
  const text = summary(machine);
  const { id, startup, state, phase } = machine;

  if (
    startup?._tag !== "notReady" ||
    state !== "running" ||
    phase !== "settled"
  ) {
    return text;
  }

  return startup.reason._tag === "inputsLost"
    ? `${text} Retry with fresh inputs: clankerbox retry ${id} --env NAME`
    : `${text} Check for partial changes before running clankerbox retry ${id}`;
};

const machineColumns: Columns<Machine> = [
  ["ID", (machine) => machine.id],
  ["STATE", stateLabel],
  ...resourceColumns,
  ["HOOKS", (machine) => machine.hooks ?? "-"],
];

const listColumns: typeof machineColumns = [
  ...machineColumns,
  ["STARTUP", summary],
  ["ERROR", (machine) => machine.error?._tag ?? "-"],
];

export const machineRows = (
  machines: readonly Machine[],
  now: DateTime.Utc
) => [
  listColumns.map(([label]) => label),
  ...machines.map((machine) =>
    listColumns.map(([, cell]) => cell(machine, now))
  ),
];

export const machineFields = (machine: Machine, now: DateTime.Utc) => [
  ...machineColumns.map(([label, cell]) => [label, cell(machine, now)]),
  ["STARTUP", startupText(machine)],
  ["RUNTIME", machine.runtime],
  ["DESIRED", machine.desired],
  ["PHASE", machine.phase],
  ["ERROR", machine.error === undefined ? "-" : errorText(machine.error)],
  ["LABELS", pairsText(machine.labels)],
];

export const encodeMachine = Schema.encodeSync(Machine);
