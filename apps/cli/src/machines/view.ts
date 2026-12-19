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

export const startupText = ({ startup, id, state, phase }: Machine): string =>
  startup === undefined
    ? "-"
    : Match.valueTags(startup, {
        pending: ({ hook }) => `Pending: ${hook}`,
        ready: () => "Ready",
        notReady: ({ hook, reason }) => {
          const failure = `Not ready: ${scriptFailed(hook, reason).message}.`;

          if (state !== "running" || phase !== "settled") {
            return `${failure} Check startup again when the machine is running and settled.`;
          }

          return reason._tag === "inputsLost"
            ? `${failure} Retry with fresh inputs: clankerbox retry ${id} --env NAME`
            : `${failure} Check for partial changes before running clankerbox retry ${id}`;
        },
      });

const machineColumns: Columns<Machine> = [
  ["ID", (machine) => machine.id],
  ["STATE", stateLabel],
  ...resourceColumns,
  ["HOOKS", (machine) => machine.hooks ?? "-"],
  ["STARTUP", startupText],
];

const listColumns: typeof machineColumns = [
  ...machineColumns,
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
  ["RUNTIME", machine.runtime],
  ["DESIRED", machine.desired],
  ["PHASE", machine.phase],
  ["ERROR", machine.error === undefined ? "-" : errorText(machine.error)],
  ["LABELS", pairsText(machine.labels)],
];

export const encodeMachine = Schema.encodeSync(Machine);
