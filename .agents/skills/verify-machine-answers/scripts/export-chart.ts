import { writeFileSync } from "node:fs";

import { applied } from "../../../../apps/server/src/chart.ts";
import {
  desiredOf,
  machineChart,
  wants,
} from "../../../../apps/server/src/machine-chart.ts";
import type {
  Leaf,
  MachineEvent,
  MachineRow,
  Stage,
  Wish,
} from "../../../../apps/server/src/machine-chart.ts";
import type {
  MachinePhase,
  OperationOn,
} from "../../../../apps/server/src/store.ts";
import {
  facts,
  failure,
  flight,
  freshBoot,
  when,
} from "../../../../apps/server/tests/chart-rows.ts";

const wishes: readonly Wish[] = ["running", "stopped"];

const kinds = [
  "make",
  "start",
  "startup",
  "stop",
  "remove",
] as const satisfies ReadonlyArray<OperationOn<"machine">["kind"]>;

const error = failure;

const resting = [
  "settled",
  "failed",
  "lost",
] as const satisfies readonly MachinePhase[];

const failedCreate = ["undoing", "undone"] as const satisfies readonly Stage[];

const undone = "undone" satisfies Leaf;

const failedLeaves = machineChart.leaves.filter((leaf) =>
  failedCreate.some((stage) => stage === machineChart.stageOf(leaf))
);

const events: ReadonlyArray<readonly [string, MachineEvent]> = [
  ["ask:running", { type: "ask", desired: "running" }],
  ["ask:stopped", { type: "ask", desired: "stopped" }],
  ["retry", { type: "retry" }],
  ["delete", { type: "delete" }],
  ...(["running", "restricted", "stopped", "missing", "unknown"] as const).map(
    (seen) =>
      [
        `read:${seen}`,
        {
          type: "read",
          seen,
          boot: freshBoot(""),
          id: "",
          at: when,
          unexpectedState: error,
        },
      ] as const
  ),
  [
    "reported:done",
    { type: "reported", status: "done", outcome: {}, at: when },
  ],
  [
    "reported:prepared",
    {
      type: "reported",
      status: "done",
      outcome: { prepared: true },
      at: when,
    },
  ],
  [
    "reported:failed",
    { type: "reported", status: "failed", outcome: {}, error },
  ],
  [
    "reported:cancelled",
    { type: "reported", status: "cancelled", outcome: {}, error },
  ],
  ["lost", { type: "lost", error }],
];

const string = (text: string) => `"${text}"`;

const bool = (value: boolean) => (value ? "TRUE" : "FALSE");

const flag = (value: boolean) => (value ? "1" : "0");

const pending = { remaining: ["initialize"] } as const;
const blocked = { ...pending, reason: { _tag: "unconfirmed" } } as const;

const cursor = (startup: MachineRow["startup"]) => {
  if (startup === undefined) {
    return "none";
  }

  return startup.reason === undefined ? "pending" : "blocked";
};

const entriesFor = (
  state: Leaf,
  wish: Wish,
  prepared: boolean,
  failed: boolean,
  name: string,
  event: MachineEvent
): readonly string[] => {
  const row: MachineRow = {
    ...facts({ desired: wish, prepared, error: failed ? error : undefined }),
    state,
  };

  const {step} = machineChart.metaOf(state);

  const op =
    step === undefined ? undefined : flight(step === "any" ? "stop" : step);

  const key = `${state}|${desiredOf(row)}|${flag(prepared)}|${flag(failed)}|${name}`;

  const cursors =
    step === "startup"
      ? [{ startup: pending, booting: false }]
      : [
          { startup: undefined, booting: false },
          { startup: undefined, booting: true },
          { startup: pending, booting: false },
          { startup: blocked, booting: false },
        ];

  let base: string | undefined;

  return cursors.flatMap(({ startup, booting }) => {
    const { next } = applied(
      machineChart,
      { ...row, startup, booting },
      event,
      op
    );

    const from = [state, desiredOf(row), prepared, failed] as const;

    const to =
      next === "removed"
        ? (["gone", "deleted", prepared, failed] as const)
        : ([
            next.state,
            desiredOf(next),
            next.prepared,
            next.error !== undefined,
          ] as const);

    const value = `${string(to[0])}, ${string(to[1])}, ${bool(to[2])}, ${bool(to[3])}`;
    const after = next === "removed" ? { startup, booting } : next;

    const same =
      cursor(startup) === cursor(after.startup) && booting === after.booting;

    const unchanged = to.every((field, at) => field === from[at]);

    if (same && startup === undefined && !booting) {
      base = value;

      return unchanged ? [] : [`E(${string(key)}, ${value})`];
    }

    if (same && (base === value || (base === undefined && unchanged))) {
      return [];
    }

    const specific = `${key}|${cursor(startup)}|${flag(booting)}`;

    return [
      `S(${string(specific)}, ${value}, ${string(cursor(after.startup))}, ${bool(after.booting)})`,
    ];
  });
};

const entries = (): readonly string[] =>
  machineChart.leaves.flatMap((state) =>
    (state.startsWith("deleting.") ? (["running"] as const) : wishes).flatMap(
      (wish) =>
        [false, true].flatMap((prepared) =>
          [false, true].flatMap((failed) =>
            events.flatMap(([name, event]) =>
              entriesFor(state, wish, prepared, failed, name, event)
            )
          )
        )
    )
  );

const set = (values: readonly string[]) => `{${values.map(string).join(", ")}}`;

const table = (rows: ReadonlyArray<readonly [string, string]>) =>
  rows.map(([key, value]) => `${string(key)} :> ${value}`).join(" @@\n  ");

const wanted = (kind: OperationOn<"machine">["kind"]) =>
  set(
    [...wishes, "deleted" as const].filter((desired) => wants(kind, desired))
  );

export const chartModule = (): string => `---------------------------- MODULE Chart ----------------------------
EXTENDS TLC

S(k, state, desired, prepared, err, startup, booting) ==
  [k |-> k, v |-> [state |-> state, desired |-> desired, prepared |-> prepared,
                   err |-> err, startup |-> startup, booting |-> booting]]

E(k, state, desired, prepared, err) == S(k, state, desired, prepared, err, "same", FALSE)

Entries == {
  ${entries().join(",\n  ")}
}

Keys == {e.k : e \\in Entries}

Table == [k \\in Keys |-> (CHOOSE e \\in Entries : e.k = k).v]

PhaseOf ==
  ${table(
    machineChart.leaves.map((leaf) => [
      leaf,
      string(machineChart.metaOf(leaf).phase),
    ])
  )}

StepOf ==
  ${table(
    machineChart.leaves.map((leaf) => [
      leaf,
      string(machineChart.metaOf(leaf).step ?? "none"),
    ])
  )}

Wanted ==
  ${table(kinds.map((kind) => [kind, wanted(kind)]))}

Resting == ${set(resting)}

FailedCreate == ${set(failedLeaves)}

Undone == ${string(undone)}
=============================================================================
`;

if (import.meta.main) {
  const [out = new URL("../model/Chart.tla", import.meta.url)] =
    process.argv.slice(2);

  writeFileSync(out, chartModule());
}
