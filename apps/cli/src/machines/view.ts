import { Machine, stateLabel } from "@gjermundgaraba/clankerbox-sdk";
import type { DateTime } from "effect";
import { Schema } from "effect";

import { errorText, pairsText } from "../command.ts";
import { resourceColumns } from "../resources.ts";
import type { Columns } from "../resources.ts";

const machineColumns: Columns<Machine> = [
  ["ID", (machine) => machine.id],
  ["STATE", stateLabel],
  ...resourceColumns,
  ["HOOKS", (machine) => machine.hooks ?? "-"],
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
