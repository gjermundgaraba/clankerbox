import { readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { Handle, MachineState } from "@clankerbox/host-contract";
import type { Report } from "@clankerbox/host-contract";
import { describe, expect, it } from "@effect/vitest";
import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import { Desired, Internal } from "@gjermundgaraba/clankerbox-sdk";
import { DateTime } from "effect";
import { setup, types } from "xstate";
import { adjacencyMapToArray, getAdjacencyMap } from "xstate/graph";

import { chartModule } from "../../../.agents/skills/verify-machine-answers/scripts/export-chart.ts";
import { applied, chartOf, leavesOf } from "../src/chart.ts";
import { desiredOf, machine, machineChart } from "../src/machine-chart.ts";
import type {
  Leaf,
  MachineEvent,
  MachineRow,
  Wish,
} from "../src/machine-chart.ts";
import type { Facts, MachinePhase, OperationOn } from "../src/store.ts";
import {
  facts,
  failure as error,
  flight,
  freshBoot,
  when as at,
} from "./chart-rows.ts";
import { standard, doubled } from "./resources.ts";

const wishes: readonly Wish[] = ["running", "stopped"];

const flags: readonly boolean[] = [false, true];

const seens = MachineState.literals;

const earlier = new Internal({ message: "an earlier failure" });

const unexpectedState = new Internal({ message: "unexpected state" });

const cut = new Internal({ message: "the make of dev ended on its host" });

const sizes = { cpu: 2, memoryMiB: 2048, diskGiB: 20 };

const handle = Handle.make("mach-1");

const due = { remaining: ["initialize", "start", "ready"] } as const;

const blocked = { ...due, reason: { _tag: "refused" } } as const;

const rowAt = (state: Leaf, fields?: Partial<Facts>): MachineRow => ({
  ...facts({
    startup: state === "made.stepping.startup" ? due : undefined,
    ...fields,
  }),
  state,
});

const onHost = (state: Leaf, kind?: OperationOn<"machine">["kind"]) => {
  const { step } = machineChart.metaOf(state);

  if (step === undefined) {
    return undefined;
  }

  return flight(step === "any" ? (kind ?? "stop") : step);
};

const go = (
  row: MachineRow,
  event: MachineEvent,
  kind?: OperationOn<"machine">["kind"]
) => applied(machineChart, row, event, onHost(row.state, kind));

const leafOf = (
  row: MachineRow,
  event: MachineEvent,
  kind?: OperationOn<"machine">["kind"]
) => {
  const { next: after } = go(row, event, kind);

  return after === "removed" ? "removed" : after.state;
};

const after = (
  row: MachineRow,
  event: MachineEvent,
  kind?: OperationOn<"machine">["kind"]
): MachineRow => {
  const { next: moved } = go(row, event, kind);

  if (moved === "removed") {
    throw new Error("the row went");
  }

  return moved;
};

const read = (seen: MachineState): Extract<MachineEvent, { type: "read" }> => ({
  type: "read",
  seen,
  boot: freshBoot("fresh"),
  id: "new",
  at,
  unexpectedState,
});

const reported = (
  report: Report & { readonly status: "done" | "failed" | "cancelled" }
): MachineEvent =>
  report.status === "done"
    ? { type: "reported", status: "done", outcome: report.outcome, at }
    : {
        type: "reported",
        status: report.status,
        outcome: report.outcome,
        error: report.error ?? error,
      };

const report = (
  status: "done" | "failed" | "cancelled",
  outcome: Report["outcome"] = {},
  why: Internal = error
) =>
  reported({
    id: "op",
    boot: "boot",
    status,
    outcome,
    error: why,
  });

const done = report("done");

const failed = report("failed");

const cancelled = report("cancelled");

const gone: MachineEvent = { type: "lost", error };

const ask = (desired: Wish): MachineEvent => ({ type: "ask", desired });

const retry: MachineEvent = { type: "retry" };

const removal: MachineEvent = { type: "delete" };

const resizing: MachineEvent = { type: "resize", sizes: doubled };

type Top = "making" | "made" | "undoing" | "undone";

interface Input {
  readonly stage: Top;
  readonly desired: Desired;
  readonly prepared: boolean;
  readonly resizing: boolean;
  readonly seen: MachineState;
}

const inputs: readonly Input[] = (
  ["making", "made", "undoing", "undone"] as const
).flatMap((stage) =>
  Desired.literals.flatMap((desired) =>
    flags.flatMap((prepared) =>
      flags.flatMap((owing) =>
        seens.map((seen) => ({
          stage,
          desired,
          prepared,
          resizing: owing,
          seen,
        }))
      )
    )
  )
);

const inputLeaves = ({
  stage,
  desired,
  prepared,
  resizing: owing,
}: Input): readonly Leaf[] => {
  if (stage === "undone") {
    return ["undone"];
  }

  if (desired === "deleted") {
    return ["deleting.due", "deleting.held"];
  }

  switch (stage) {
    case "making": {
      return ["making.due"];
    }

    case "undoing": {
      return ["undoing.due", "undoing.held"];
    }

    case "made": {
      const leaves: Leaf[] = ["made.observing", "made.settled", "made.lost"];

      if (desired === "running" && !owing) {
        leaves.push("made.checkingStart");

        if (prepared) {
          leaves.push("made.checkingRetry");
        }
      }

      return leaves;
    }
  }
};

const inputRow = (input: Input, state: Leaf) =>
  rowAt(state, {
    desired: input.desired === "deleted" ? "running" : input.desired,
    prepared: input.prepared,
    resize: input.resizing ? standard : undefined,
  });

const decide = (input: Input): Leaf | "removed" =>
  leafOf(inputRow(input, inputLeaves(input)[0] ?? "undone"), read(input.seen));

const madeInputs = inputs.filter(({ stage }) => stage === "made");

const askedOf = ({ desired }: Input) => desired !== "deleted";

const readable = ({ seen }: Input) => seen !== "unknown" && seen !== "missing";

type Readable = "running" | "stopped";

const stepped = {
  start: "made.stepping.starting",
  stop: "made.stepping.stopping",
} as const;

const settles = "made.settled";

const resting = [settles, settles] as const;

const decisions: Readonly<
  Record<Wish, Readonly<Record<Readable, readonly [Leaf, Leaf]>>>
> = {
  running: {
    running: [stepped.start, settles],
    stopped: [stepped.start, stepped.start],
  },
  stopped: {
    running: [stepped.stop, stepped.stop],
    stopped: resting,
  },
};

const sentFrom: Partial<Record<Leaf, Leaf>> = {
  "making.due": "making.sent",
  "undoing.due": "undoing.sent",
  "undoing.held": "undoing.sent",
  "deleting.due": "deleting.sent",
  "deleting.held": "deleting.sent",
};

const decidedBy = (from: Leaf, input: Input): Leaf => {
  const { seen, prepared, resizing: owing } = input;
  const sent = sentFrom[from];

  if (sent !== undefined) {
    return sent;
  }

  if (from === "undone" || seen === "unknown") {
    return from;
  }

  if (seen === "missing") {
    return "made.lost";
  }

  if (seen === "restricted") {
    if (owing) {
      return "made.failed";
    }

    if (input.desired === "stopped") {
      return stepped.stop;
    }

    return prepared &&
      (from === "made.settled" ||
        from === "made.checkingStart" ||
        from === "made.checkingRetry")
      ? settles
      : "made.failed";
  }

  if (
    seen === "stopped" &&
    input.desired === "running" &&
    from !== "made.checkingStart" &&
    (from === "made.settled" || from === "made.lost" || (prepared && !owing))
  ) {
    return "made.failed";
  }

  if (owing) {
    return "made.stepping.resizing";
  }

  if (
    input.desired === "running" &&
    !prepared &&
    (from === "made.lost" || from === "made.settled")
  ) {
    return "made.failed";
  }

  const wish = input.desired === "deleted" ? "running" : input.desired;

  return decisions[wish][seen][prepared ? 1 : 0];
};

const vmAfter: Partial<Record<Leaf, MachineState>> = {
  "making.sent": "running",
  "made.stepping.starting": "running",
  "made.stepping.stopping": "stopped",
};

const restsWithin = (input: Input, steps: number) => {
  let row = inputRow(input, inputLeaves(input)[0] ?? "undone");
  let { seen } = input;

  for (let taken = 0; taken <= steps; taken += 1) {
    const moved = after(row, read(seen));

    if (machineChart.metaOf(moved.state).step === undefined) {
      return true;
    }

    seen = vmAfter[moved.state] ?? seen;
    row = after(moved, done);
  }

  return false;
};

describe("a read", () => {
  it("decides as its table says, from every leaf a read is sent to", () => {
    const table = inputs.flatMap((input) =>
      inputLeaves(input).map((from) => ({
        from,
        input,
        chart: leafOf(inputRow(input, from), read(input.seen)),
        decided: decidedBy(from, input),
      }))
    );

    expect(table).toHaveLength(435);
    expect(
      table.filter(({ chart, decided }) => chart !== decided)
    ).toStrictEqual([]);
  });

  it("a machine asked to be deleted is deleted, whatever else holds", () => {
    expect(
      inputs.filter(
        (input) =>
          input.desired === "deleted" &&
          input.stage !== "undone" &&
          decide(input) !== "deleting.sent"
      )
    ).toStrictEqual([]);
  });

  it("a failed make being undone is deleted, whatever was asked since", () => {
    expect(
      inputs.filter(
        (input) =>
          input.stage === "undoing" &&
          askedOf(input) &&
          decide(input) !== "undoing.sent"
      )
    ).toStrictEqual([]);
  });

  it("a failed create once undone rests failed, whatever else holds, until a delete", () => {
    expect(
      inputs.filter(
        (input) => input.stage === "undone" && decide(input) !== "undone"
      )
    ).toStrictEqual([]);
  });

  it("a machine not made is made, whatever the runtime reads: only a delete stops its making", () => {
    expect(
      inputs.filter(
        (input) =>
          input.stage === "making" &&
          askedOf(input) &&
          decide(input) !== "making.sent"
      )
    ).toStrictEqual([]);
  });

  it("a made machine asked to stop is never made or started", () => {
    expect(
      madeInputs.filter(
        (input) =>
          input.desired === "stopped" &&
          ["making.sent", "made.stepping.starting"].includes(decide(input))
      )
    ).toStrictEqual([]);
  });

  it("a made machine asked to stop is stopped only from running", () => {
    expect(
      madeInputs.filter(
        (input) =>
          input.desired === "stopped" &&
          !input.resizing &&
          (decide(input) === "made.stepping.stopping") !==
            (input.seen === "running" || input.seen === "restricted")
      )
    ).toStrictEqual([]);
  });

  it("a running machine settles only once it is made, runs and is prepared, with no resize left", () => {
    expect(
      inputs.filter(
        (input) =>
          input.desired === "running" &&
          decide(input) === "made.settled" &&
          !(
            input.stage === "made" &&
            input.seen === "running" &&
            input.prepared &&
            !input.resizing
          )
      )
    ).toStrictEqual([]);
  });

  it("a resize needs a readable, unrestricted machine", () => {
    expect(
      madeInputs.filter(
        (input) =>
          input.resizing &&
          askedOf(input) &&
          readable(input) &&
          decide(input) !==
            (input.seen === "restricted"
              ? "made.failed"
              : "made.stepping.resizing")
      )
    ).toStrictEqual([]);
  });

  it("a resize waits for a machine the runtime can't read, and for one it no longer has", () => {
    const unread = madeInputs.filter(
      (input) => input.resizing && askedOf(input) && !readable(input)
    );

    expect(unread.map((input) => [input.seen, decide(input)])).toStrictEqual(
      unread.map(({ seen }) => [
        seen,
        seen === "unknown" ? "made.observing" : "made.lost",
      ])
    );
  });

  it("no step but a make or a delete runs on a machine that isn't made", () => {
    expect(
      inputs.filter(
        (input) =>
          input.stage !== "made" && decide(input).startsWith("made.stepping.")
      )
    ).toStrictEqual([]);
  });

  it("against a runtime whose every step succeeds, a machine not deleted rests within a make, a resize and a start", () => {
    expect(
      inputs.filter(
        (input) =>
          input.stage !== "undoing" && askedOf(input) && !restsWithin(input, 3)
      )
    ).toStrictEqual([]);
  });

  it("a machine that goes missing between hooks cannot run the next on a sweep", () => {
    const first = rowAt("made.stepping.startup", { prepared: true });
    const missing = after(after(first, done), read("missing"));
    const found = after(missing, read("running"));

    expect(found).toMatchObject({
      state: "made.settled",
      startup: { remaining: ["start", "ready"], reason: { _tag: "refused" } },
    });
  });

  it("a failed machine takes no read: it rests until the next request", () => {
    const row = rowAt("made.failed", { error });

    expect(go(row, read("stopped"))).toStrictEqual({
      next: row,
      finish: false,
    });
  });
});

describe("wants", () => {
  it("the wire's desired is deleted exactly under deleting, whatever wish the row keeps", () => {
    expect(
      machineChart.leaves.filter(
        (state) =>
          (desiredOf(rowAt(state)) === "deleted") !==
          state.startsWith("deleting.")
      )
    ).toStrictEqual([]);
  });
});

describe("a report", () => {
  it("a make cut short by a delete leaves the delete to run", () => {
    expect(after(rowAt("deleting.draining"), cancelled, "make")).toMatchObject({
      state: "deleting.due",
      error: undefined,
    });
  });

  it("a make's handle stays on every report, so a later step acts on its VM", () => {
    for (const status of ["done", "failed", "cancelled"] as const) {
      for (const state of ["making.sent", "deleting.draining"] as const) {
        expect(
          after(rowAt(state), report(status, { handle }), "make").handle
        ).toBe(handle);
      }
    }
  });

  it("a delete keeps a running make's handle whether it arrives before or during draining", () => {
    const sent = rowAt("making.sent");
    const ran = { type: "ran", handle } as const;

    for (const draining of [
      after(after(sent, ran), removal),
      after(after(sent, removal), ran, "make"),
    ]) {
      expect(draining.state).toBe("deleting.draining");
      expect(after(draining, cancelled, "make").handle).toBe(handle);
      expect(after(draining, gone, "make").handle).toBe(handle);
    }
  });
});

describe("what a write begins and finishes", () => {
  it("a read that enters a leaf with a step begins its operation", () => {
    const {
      next: row,
      begin,
      finish,
    } = go(rowAt("made.observing", { prepared: true }), read("running"));

    expect([finish, begin]).toStrictEqual([false, undefined]);
    expect(row).toMatchObject({ state: "made.settled" });

    expect(go(rowAt("made.observing"), read("stopped")).begin).toStrictEqual({
      id: "new",
      kind: "start",
      resource: "machine",
      name: "dev",
      host: "linux",
      boot: "fresh",
      leases: [{ resource: "machine", name: "dev", mode: "own" }],
    });
  });

  it("a report finishes the operation, and a delete during a step keeps it in flight", () => {
    expect([
      go(rowAt("made.stepping.stopping"), done).finish,
      go(rowAt("made.stepping.stopping"), removal),
      go(rowAt("undoing.sent"), removal).finish,
      go(rowAt("deleting.draining"), done).finish,
      go(rowAt("deleting.sent"), done),
    ]).toMatchObject([
      true,
      { next: { state: "deleting.draining" }, finish: false },
      false,
      true,
      { next: "removed", finish: true },
    ]);

    expect(go(rowAt("made.stepping.stopping"), removal).begin).toBeUndefined();
    expect(go(rowAt("undoing.sent"), removal).begin).toBeUndefined();
  });

  it("a delete of a failed create takes its row with it, and its error goes in any other delete", () => {
    expect(go(rowAt("undone", { error }), removal)).toStrictEqual({
      next: "removed",
      finish: false,
    });

    expect(
      machineChart.leaves
        .filter((state) => state !== "undone")
        .filter(
          (state) => after(rowAt(state, { error }), removal).error !== undefined
        )
    ).toStrictEqual([]);
  });

  it("a leaf is followed exactly when it has a step, and only a read leaves observing", () => {
    expect(
      machineChart.leaves.filter(
        (state) =>
          (machineChart.metaOf(state).step === undefined) ===
            (machineChart.activityOf(state) === "follow") ||
          (machineChart.phaseOf(state) === "observing" &&
            machineChart.activityOf(state) === "none")
      )
    ).toStrictEqual([]);
  });
});

const rests: ReadonlySet<MachinePhase> = new Set<MachinePhase>([
  "settled",
  "failed",
  "lost",
]);

describe("a request", () => {
  it("takes the row out of rest in the write that records it, or is refused and writes nothing", () => {
    const atRest = machineChart.leaves.filter((state) =>
      rests.has(machineChart.phaseOf(state))
    );

    const stays = atRest.flatMap((state) =>
      [...wishes.map(ask), retry, resizing, removal].flatMap((event) => {
        const row = rowAt(state);
        const { next: moved } = go(row, event);

        if (moved === "removed" || moved === row) {
          return moved === row ? [[state, event.type]] : [];
        }

        return rests.has(machineChart.phaseOf(moved.state))
          ? [["rests", state]]
          : [];
      })
    );

    expect(atRest).toStrictEqual([
      "made.settled",
      "made.lost",
      "made.failed",
      "undoing.held",
      "undone",
      "deleting.held",
    ]);

    expect(new Set(stays.map(String))).toStrictEqual(
      new Set([
        "undoing.held,ask",
        "undoing.held,retry",
        "undoing.held,resize",
        "undone,ask",
        "undone,retry",
        "undone,resize",
        "deleting.held,ask",
        "deleting.held,retry",
        "deleting.held,resize",
      ])
    );
  });
});

const phases: Readonly<Record<Leaf, MachinePhase>> = {
  "making.due": "observing",
  "making.sent": "creating",
  "made.checkingStart": "observing",
  "made.checkingRetry": "observing",
  "made.observing": "observing",
  "made.settled": "settled",
  "made.lost": "lost",
  "made.failed": "failed",
  "made.stepping.starting": "starting",
  "made.stepping.startup": "starting",
  "made.stepping.stopping": "stopping",
  "made.stepping.resizing": "resizing",
  "undoing.due": "observing",
  "undoing.sent": "deleting",
  "undoing.held": "failed",
  undone: "failed",
  "deleting.draining": "deleting",
  "deleting.due": "observing",
  "deleting.sent": "deleting",
  "deleting.held": "failed",
};

const edgesEvents = [
  ["start", ask("running")],
  ["stop", ask("stopped")],
  ["retry", retry],
  ["resize", resizing],
  ["delete", removal],
  ["ran", { type: "ran", handle }],
  ["done", done],
  ["failed", failed],
  ["cancelled", cancelled],
  ["lost", gone],
] as const satisfies ReadonlyArray<readonly [string, MachineEvent]>;

type Edge = (typeof edgesEvents)[number][0];

type Edges = Readonly<Partial<Record<Edge, Leaf | "removed">>>;

const madeAtRest = {
  start: "made.checkingStart",
  stop: "made.observing",
  retry: "made.checkingRetry",
  resize: "made.observing",
  delete: "deleting.due",
} as const;

const stepping = {
  delete: "deleting.draining",
  done: "made.observing",
  failed: "made.failed",
  cancelled: "made.observing",
  lost: "made.observing",
} as const;

const edges: Readonly<Record<Leaf, Edges>> = {
  "making.due": {
    delete: "deleting.due",
  },
  "making.sent": {
    delete: "deleting.draining",
    ran: "making.sent",
    done: "made.observing",
    failed: "undoing.due",
    cancelled: "undoing.due",
    lost: "undoing.due",
  },
  "made.checkingStart": { delete: "deleting.due" },
  "made.checkingRetry": { delete: "deleting.due" },
  "made.observing": { delete: "deleting.due" },
  "made.settled": madeAtRest,
  "made.lost": madeAtRest,
  "made.failed": madeAtRest,
  "made.stepping.starting": stepping,
  "made.stepping.startup": { ...stepping, failed: "made.observing" },
  "made.stepping.stopping": stepping,
  "made.stepping.resizing": stepping,
  "undoing.due": { delete: "deleting.due" },
  "undoing.sent": {
    delete: "deleting.sent",
    done: "undone",
    failed: "undoing.held",
    cancelled: "undoing.due",
    lost: "undoing.due",
  },
  "undoing.held": { delete: "deleting.due" },
  undone: { delete: "removed" },
  "deleting.draining": {
    delete: "deleting.draining",
    ran: "deleting.draining",
    done: "deleting.due",
    failed: "deleting.due",
    cancelled: "deleting.due",
    lost: "deleting.due",
  },
  "deleting.due": { delete: "deleting.due" },
  "deleting.sent": {
    delete: "deleting.sent",
    done: "removed",
    failed: "deleting.held",
    cancelled: "deleting.due",
    lost: "deleting.due",
  },
  "deleting.held": { delete: "deleting.due" },
};

const wished: Partial<Record<Leaf, Wish>> = {
  "made.stepping.stopping": "stopped",
};

const kindsOf = (state: Leaf) => {
  const { step } = machineChart.metaOf(state);

  return step === "any"
    ? (["make", "start", "startup", "stop", "resize"] as const)
    : [step];
};

const fixtures = machineChart.leaves.flatMap((state) =>
  wishes.flatMap((desired) =>
    flags.flatMap((prepared) =>
      flags.flatMap((erred) =>
        flags.flatMap((owing) =>
          kindsOf(state).map((kind) => ({
            row: rowAt(state, {
              desired,
              prepared,
              error: erred ? earlier : undefined,
              resize: owing ? doubled : undefined,
              handle,
            }),
            op: kind === undefined ? undefined : flight(kind),
          }))
        )
      )
    )
  )
);

type Write = [
  says: string,
  row: MachineRow,
  event: MachineEvent,
  writes: Partial<MachineRow>,
  kind?: OperationOn<"machine">["kind"],
];

const prepared = { prepared: true };

const factsWritten: readonly Write[] = [
  [
    "a make done tells its handle, and its machine is still to prepare",
    rowAt("making.sent", prepared),
    report("done", { handle }),
    { state: "made.observing", prepared: false, boots: 1, handle },
  ],
  [
    "a make that finished preparation needs no start",
    rowAt("making.sent"),
    report("done", { handle, prepared: true }),
    {
      state: "made.observing",
      prepared: true,
      boots: 1,
      handle,
    },
  ],
  [
    "a start done that booted a machine read stopped counts the boot",
    rowAt("made.stepping.starting", { booting: true, boots: 2 }),
    done,
    { state: "made.observing", prepared: true, booting: false, boots: 3 },
  ],
  [
    "a start that fails counts no boot",
    rowAt("made.stepping.starting", { booting: true, boots: 2 }),
    failed,
    { state: "made.failed", error, booting: false },
  ],
  [
    "a machine at rest running that its runtime stopped unasked rests failed saying so, and isn't started again",
    rowAt("made.settled", { ...prepared, boots: 2 }),
    read("stopped"),
    {
      state: "made.failed",
      error: unexpectedState,
      unasked: { what: "stopped", at },
    },
  ],
  [
    "a machine its runtime stopped unasked just after a start of ours rests failed saying so, and isn't started again",
    rowAt("made.observing", { ...prepared, boots: 2 }),
    read("stopped"),
    {
      state: "made.failed",
      error: unexpectedState,
      unasked: { what: "stopped", at },
    },
  ],
  [
    "a resize of a machine resting failed after its runtime stopped it unasked leaves it stopped, failed again",
    rowAt("made.observing", {
      ...prepared,
      boots: 2,
      unasked: { what: "stopped", at: DateTime.makeUnsafe(1) },
    }),
    read("stopped"),
    {
      state: "made.failed",
      error: unexpectedState,
      unasked: { what: "stopped", at },
    },
  ],
  [
    "a stopped machine read stopped is what was asked, and no change unasked",
    rowAt("made.settled", { desired: "stopped", boots: 2 }),
    read("stopped"),
    {},
  ],
  [
    "a stop read once it is done settles, and is no change unasked",
    rowAt("made.observing", { desired: "stopped", boots: 2 }),
    read("stopped"),
    { state: "made.settled" },
  ],
  [
    "a start asked of a machine its runtime stopped unasked boots it and requires fresh preparation",
    rowAt("made.checkingStart", {
      ...prepared,
      boots: 2,
      unasked: { what: "stopped", at },
    }),
    read("stopped"),
    { state: "made.stepping.starting", booting: true, prepared: false },
  ],
  [
    "a machine at rest stopped that runs unasked is recorded so, with its boot, and stopped again",
    rowAt("made.settled", { desired: "stopped", boots: 2 }),
    read("running"),
    {
      state: "made.stepping.stopping",
      boots: 3,
      unasked: { what: "started", at },
    },
  ],
  [
    "a machine missing after a lost start ends that boot attempt and is recorded lost unasked",
    rowAt("made.observing", { booting: true }),
    read("missing"),
    { state: "made.lost", booting: false, unasked: { what: "lost", at } },
  ],
  [
    "a lost disk no longer carries the last guest refusal",
    rowAt("made.settled", { ...prepared, error: earlier }),
    read("missing"),
    { state: "made.lost", error: undefined, unasked: { what: "lost", at } },
  ],
  [
    "a lost machine read lost again keeps when it was first found lost",
    rowAt("made.lost", {
      boots: 2,
      unasked: { what: "lost", at: DateTime.makeUnsafe(1) },
    }),
    read("missing"),
    {},
  ],
  [
    "a start done prepares its machine",
    rowAt("made.stepping.starting"),
    done,
    { state: "made.observing", prepared: true },
  ],
  [
    "a failed preparation blocks the first unattempted hook",
    rowAt("made.stepping.starting", { startup: due, booting: true }),
    failed,
    { state: "made.failed", booting: false, error, startup: blocked },
  ],
  [
    "a stopped retry preserves the block without waking the VM",
    rowAt("made.checkingRetry", { ...prepared, startup: blocked }),
    read("stopped"),
    {
      state: "made.failed",
      error: unexpectedState,
      unasked: { what: "stopped", at },
    },
  ],
  [
    "a restricted retry leaves the blocked hook available for a later retry",
    rowAt("made.checkingRetry", { ...prepared, startup: blocked }),
    read("restricted"),
    { state: "made.settled", error: unexpectedState },
  ],
  [
    "a restricted resize leaves no work for a later stop",
    rowAt("made.observing", { ...prepared, resize: standard }),
    read("restricted"),
    { state: "made.failed", resize: undefined, error: unexpectedState },
  ],
  [
    "a retry consumes permission in the write that leases the hook",
    rowAt("made.checkingRetry", { ...prepared, startup: blocked }),
    read("running"),
    { state: "made.stepping.startup", startup: due },
  ],
  [
    "a hook cut short cannot be assumed not to have run",
    rowAt("made.stepping.startup", prepared),
    cancelled,
    {
      state: "made.observing",
      startup: { ...due, reason: { _tag: "unconfirmed" } },
    },
  ],
  [
    "a stop done leaves the machine to prepare again",
    rowAt("made.stepping.stopping", { desired: "stopped", ...prepared }),
    done,
    { state: "made.observing", prepared: false },
  ],
  [
    "a resize leaves the machine unprepared, as its host stops one that runs",
    rowAt("made.observing", { ...prepared, resize: standard }),
    read("running"),
    { state: "made.stepping.resizing", prepared: false, resize: undefined },
  ],
  [
    "a resize that stopped its machine tells its sizes and lets it start",
    rowAt("made.stepping.resizing"),
    report("done", { sizes, stoppedForResize: true }),
    { state: "made.observing", ...sizes },
  ],
  [
    "a make that fails says why, and keeps the handle it told",
    rowAt("making.sent"),
    report("failed", { handle }),
    { state: "undoing.due", error, handle },
  ],
  [
    "a make cut short says it was",
    rowAt("making.sent"),
    report("cancelled", {}, cut),
    { state: "undoing.due", error: cut },
  ],
  [
    "a make lost says why",
    rowAt("making.sent"),
    gone,
    { state: "undoing.due", error },
  ],
  [
    "a resize cut short keeps the sizes it told",
    rowAt("made.stepping.resizing"),
    report("cancelled", { sizes }),
    { state: "made.observing", desired: "stopped", ...sizes },
  ],
  [
    "a VM start lost is decided afresh, and says nothing",
    rowAt("made.stepping.starting"),
    gone,
    { state: "made.observing" },
  ],
  [
    "a remove of a failed create that fails keeps the make's error",
    rowAt("undoing.sent", { error: earlier }),
    failed,
    { state: "undoing.held" },
  ],
  [
    "a delete that fails says why, also of a failed create, whose error the delete cleared",
    rowAt("deleting.sent"),
    failed,
    { state: "deleting.held", error },
  ],
  [
    "a step that fails under a delete goes on to the delete at once, keeping what it read but not its error, which isn't the delete's",
    rowAt("deleting.draining", prepared),
    report("failed", { sizes }),
    { state: "deleting.due", ...sizes },
    "resize",
  ],
  [
    "a start done under a delete goes on to the delete",
    rowAt("deleting.draining"),
    done,
    { state: "deleting.due" },
    "start",
  ],
  [
    "a make lost under a delete goes on to the delete with no error to show",
    rowAt("deleting.draining"),
    gone,
    { state: "deleting.due" },
    "make",
  ],
  [
    "under a delete a report leaves prepared alone, which nothing reads again",
    rowAt("deleting.draining", prepared),
    done,
    { state: "deleting.due" },
    "stop",
  ],
  [
    "a wish to run clears the error but keeps preparation until a stopped read",
    rowAt("made.failed", { error: earlier, ...prepared }),
    ask("running"),
    { state: "made.checkingStart", error: undefined },
  ],
  [
    "any other wish keeps what is prepared",
    rowAt("made.failed", { error: earlier, ...prepared }),
    ask("stopped"),
    { state: "made.observing", desired: "stopped", error: undefined },
  ],
  [
    "a resize is owed, and clears what failed",
    rowAt("made.failed", { error: earlier, ...prepared }),
    resizing,
    { state: "made.observing", resize: doubled, error: undefined },
  ],
  [
    "a delete during a step reads deleting at once",
    rowAt("made.stepping.stopping", { desired: "stopped", error: earlier }),
    removal,
    { state: "deleting.draining", error: undefined },
  ],
  [
    "a stopped machine starts without recording an unasked change",
    rowAt("made.observing"),
    read("stopped"),
    { state: "made.stepping.starting", booting: true },
  ],
];

const toldPrepared = report("done", { prepared: true });

const madeFrom = (desired: Wish) =>
  after(rowAt("making.sent", { desired }), toldPrepared);

const representatives: readonly MachineEvent[] = [
  ...wishes.map(ask),
  retry,
  removal,
  resizing,
  ...seens.map((seen) => read(seen)),
  { type: "ran", handle },
  done,
  toldPrepared,
  failed,
  cancelled,
  gone,
];

const heap = () => {
  runInNewContext("gc()");

  return process.memoryUsage().heapUsed;
};

const writes = (count: number) => {
  const observing = rowAt("made.observing", { desired: "stopped" });
  const stopping = rowAt("made.stepping.stopping", { desired: "stopped" });
  const stop = flight("stop");

  for (let taken = 0; taken < count; taken += 1) {
    if (taken % 2 === 0) {
      applied(machineChart, observing, read("running"), undefined);
    } else {
      applied(machineChart, stopping, done, stop);
    }
  }
};

describe("the chart", () => {
  it("in every walk a transition's only effect is ending an actor no row has, as the row goes, and a leaf that doesn't take an event hands back the snapshot it was given, which is how applied tells", () => {
    const steps = fixtures.flatMap(({ row, op }) =>
      representatives.map((event) => {
        let effects: readonly unknown[] = [];
        let same = false;

        const { next } = applied(
          {
            ...machineChart,
            transition: (before, sent) => {
              const [moved, ...rest] = machineChart.transition(before, sent);

              effects = rest.flat();
              same = moved === before;

              return [moved, ...rest];
            },
          },
          row,
          event,
          op
        );

        return { event: event.type, effects, same, next, row };
      })
    );

    const ending: readonly unknown[] = [
      expect.objectContaining({ type: "@xstate.terminate" }),
    ];

    expect(steps.some(({ next }) => next === "removed")).toBe(true);
    expect(steps.map(({ effects }) => effects)).toStrictEqual(
      steps.map(({ next }) => (next === "removed" ? ending : []))
    );
    expect(steps.some(({ same }) => same)).toBe(true);
    expect(
      steps.filter(({ same, next, row }) => same !== (next === row))
    ).toStrictEqual([]);
  });

  it("takes every event from every leaf where its table says, and writes nothing for one the table doesn't name", () => {
    const table = machineChart.leaves.flatMap((state) => {
      const row = rowAt(state, { desired: wished[state] ?? "running" });

      return edgesEvents.map(([edge, event]) => {
        const { next } = go(row, event);

        return {
          state,
          edge,
          chart: next === row ? undefined : leafOf(row, event),
          named: edges[state][edge],
        };
      });
    });

    expect(table).toHaveLength(machineChart.leaves.length * edgesEvents.length);
    expect(table.filter(({ chart, named }) => chart !== named)).toStrictEqual(
      []
    );
  });

  it("a make that reports prepared settles with no start, checked with every event from every leaf", () => {
    const apart = fixtures.flatMap(({ row, op }) => {
      const { next: plain } = applied(machineChart, row, done, op);
      const { next: flagged } = applied(machineChart, row, toldPrepared, op);

      const expected =
        row.state === "making.sent" && plain !== "removed"
          ? { ...plain, prepared: true }
          : plain;

      return JSON.stringify(flagged) === JSON.stringify(expected)
        ? []
        : [[row.state, row.desired, row.prepared]];
    });

    const decided = wishes.map((desired) => [
      desired,
      leafOf(madeFrom(desired), read("running")),
    ]);

    expect(apart).toStrictEqual([]);
    expect(decided).toStrictEqual([
      ["running", "made.settled"],
      ["stopped", "made.stepping.stopping"],
    ]);
  });

  it.each(factsWritten)("%s", (_, row, event, written, kind) => {
    expect(after(row, event, kind)).toStrictEqual({ ...row, ...written });
  });

  it("past a host's capacity, a create takes the next host, and a remove with none to go to rests undone", () => {
    const row = rowAt("undoing.sent", {
      error: earlier,
      handle,
      prepared: true,
    });

    const move = {
      host: "other",
      instance: "moved-instance",
      runtime: presets.tart.traits.runtime,
      source: { type: "snapshot", name: "web", copy: "built" },
    } as const;

    expect(
      after(row, {
        type: "reported",
        status: "done",
        outcome: {},
        at,
        fallback: move,
      })
    ).toStrictEqual({
      ...row,
      ...move,
      state: "making.due",
      error: undefined,
      handle: undefined,
    });
    expect(after(row, done)).toStrictEqual({
      ...row,
      state: "undone",
      undoneAt: at,
    });
  });

  it("reaches every leaf, with these events from a create", () => {
    const adjacency = getAdjacencyMap(machine, {
      input: facts({ startup: due }),
      events: [...representatives],
      serializeState: ({ value, context }) =>
        JSON.stringify({
          value,
          context: {
            ...context,
            boots: "unbounded",
            booting: "decides no target",
            unasked: "decides no target",
          },
        }),
    });

    const reached = adjacencyMapToArray(adjacency).map(
      ({ nextState }) => nextState
    );

    expect(
      machineChart.leaves.filter(
        (leaf) => !reached.some((state) => state.matches(leaf))
      )
    ).toStrictEqual([]);
    expect(reached.some(({ status }) => status === "done")).toBe(true);
  });

  it("every leaf shows the phase the table names, and its stage is the top of its path", () => {
    expect(
      machineChart.leaves.filter(
        (state) =>
          machineChart.phaseOf(state) !== phases[state] ||
          machineChart.stageOf(state) !== state.split(".")[0]
      )
    ).toStrictEqual([]);
  });

  it("has a leaf for each row the table names, and no other", () => {
    expect([...machineChart.leaves].toSorted()).toStrictEqual(
      Object.keys(phases).toSorted()
    );
    expect(
      leavesOf(machine).filter(
        (leaf) => !machineChart.leaves.some((row) => row === leaf)
      )
    ).toStrictEqual(["gone"]);
  });

  it("a transition that throws reaches the caller, so its write rolls back", () => {
    const thrown = setup({
      schemas: {
        context: types<{ readonly name: string; readonly host: string }>(),
        events: { boom: types<object>() },
      },
    }).createMachine({
      context: { name: "dev", host: "linux" },
      id: "thrown",
      initial: "here",
      states: {
        here: {
          on: {
            boom: () => {
              throw error;
            },
          },
        },
      },
    });

    const chart = chartOf(thrown, "machine", () => {
      throw new Error("no step here");
    });

    expect(() =>
      applied(
        chart,
        { name: "dev", host: "linux", state: "here" },
        { type: "boom" },
        undefined
      )
    ).toThrow(error);
  });

  it("the model's table is the chart's", () => {
    expect(
      readFileSync(
        new URL(
          "../../../.agents/skills/verify-machine-answers/model/Chart.tla",
          import.meta.url
        ),
        "utf8"
      )
    ).toBe(chartModule());
  });

  it(
    "100,000 writes retain nothing: no snapshot outlives its call",
    { timeout: 60_000 },
    () => {
      setFlagsFromString("--expose-gc");
      writes(10_000);

      const before = heap();

      writes(100_000);

      expect((heap() - before) / 100_000).toBeLessThan(100);
    }
  );
});
