import { Handle } from "@clankerbox/host-contract";
import { describe, expect, it } from "@effect/vitest";
import { Internal, Missing } from "@gjermundgaraba/clankerbox-sdk";
import { adjacencyMapToArray, getAdjacencyMap } from "xstate/graph";

import { applied, leavesOf } from "../src/chart.ts";
import { copy, copyChart } from "../src/copy-chart.ts";
import type { CopyEvent, CopyRow, Leaf } from "../src/copy-chart.ts";
import { Operations } from "../src/store.ts";
import type { CopyFacts, OperationOn, ShownPhase } from "../src/store.ts";
import {
  copyFacts,
  copyFlight,
  failure as error,
  freshBoot,
} from "./chart-rows.ts";

const earlier = new Internal({ message: "an earlier failure" });

const rowAt = (state: Leaf, fields?: Partial<CopyFacts>) =>
  ({ ...copyFacts(fields), state }) satisfies CopyRow;

const onHost = (state: Leaf, kind?: OperationOn<"copy">["kind"]) => {
  const { step } = copyChart.metaOf(state);

  if (step === undefined) {
    return undefined;
  }

  return copyFlight(step === "any" ? (kind ?? "publish") : step);
};

const go = (
  row: CopyRow,
  event: CopyEvent,
  kind?: OperationOn<"copy">["kind"]
) => applied(copyChart, row, event, onHost(row.state, kind));

const leafOf = (row: CopyRow, event: CopyEvent) => {
  const { next } = go(row, event);

  return next === "removed" ? "removed" : next.state;
};

const after = (row: CopyRow, event: CopyEvent): CopyRow => {
  const { next } = go(row, event);

  if (next === "removed") {
    throw new Error("the row went");
  }

  return next;
};

const removal: CopyEvent = { type: "delete" };

const read: CopyEvent = {
  type: "read",
  boot: freshBoot("fresh"),
  id: "new",
};

const done: CopyEvent = { type: "reported", status: "done" };

const failed: CopyEvent = {
  type: "reported",
  status: "failed",
  error,
  cleared: false,
};

const cancelled: CopyEvent = {
  type: "reported",
  status: "cancelled",
  error,
  cleared: false,
};

const gone: CopyEvent = { type: "lost", error };

const vanished: CopyEvent = {
  type: "missing",
  host: "linux",
  error: new Missing({
    message: "copy snap is missing from the smolvm runtime of this host",
    copy: "snap",
  }),
};

const events = {
  removal,
  read,
  done,
  failed,
  cancelled,
  gone,
  vanished,
};

const names = [
  "removal",
  "read",
  "done",
  "failed",
  "cancelled",
  "gone",
  "vanished",
] as const;

type Edge = (typeof names)[number];

const edges: Readonly<
  Record<Leaf, Readonly<Partial<Record<Edge, Leaf | "removed">>>>
> = {
  "publishing.due": {
    removal: "deleting.due",
    read: "publishing.sent",
  },
  "publishing.sent": {
    removal: "deleting.draining",
    done: "ready",
    failed: "discarding.due",
    cancelled: "discarding.due",
    gone: "discarding.due",
  },
  ready: {
    removal: "deleting.due",
    vanished: "unavailable",
  },
  "discarding.due": {
    removal: "deleting.due",
    read: "discarding.sent",
  },
  "discarding.sent": {
    removal: "deleting.sent",
    done: "failed",
    failed: "discarding.held",
    cancelled: "discarding.due",
    gone: "discarding.due",
  },
  "discarding.held": {
    removal: "deleting.due",
    read: "discarding.sent",
  },
  "deleting.draining": {
    removal: "deleting.draining",
    done: "deleting.due",
    failed: "deleting.due",
    cancelled: "deleting.due",
    gone: "deleting.due",
  },
  "deleting.due": {
    removal: "deleting.due",
    read: "deleting.sent",
  },
  "deleting.sent": {
    removal: "deleting.sent",
    done: "removed",
    failed: "deleting.held",
    cancelled: "deleting.due",
    gone: "deleting.due",
  },
  "deleting.held": {
    removal: "deleting.due",
    read: "deleting.sent",
  },
  unavailable: { removal: "deleting.due" },
  failed: { removal: "removed" },
};

const phases: Readonly<Record<Leaf, ShownPhase>> = {
  "publishing.due": "publishing",
  "publishing.sent": "publishing",
  ready: "ready",
  unavailable: "failed",
  "discarding.due": "failed",
  "discarding.sent": "failed",
  "discarding.held": "failed",
  "deleting.draining": "deleting",
  "deleting.due": "deleting",
  "deleting.sent": "deleting",
  "deleting.held": "deleting",
  failed: "failed",
};

const representatives = Object.values(events);

const clearing: readonly Leaf[] = [
  "discarding.due",
  "discarding.held",
  "deleting.due",
  "deleting.held",
];

const fixtures = copyChart.leaves.flatMap((state) => {
  const { step } = copyChart.metaOf(state);

  const kinds: ReadonlyArray<OperationOn<"copy">["kind"]> =
    step === "any" ? Operations.copy.fields.kind.literals : ["publish"];

  return [undefined, earlier].flatMap((held) =>
    kinds.map((kind) => ({
      row: rowAt(state, { error: held }),
      op: onHost(state, kind),
    }))
  );
});

const rowsFromAPublication = (): readonly CopyRow[] => {
  const rows = new Map<string, CopyRow>();
  const walking = [rowAt("publishing.due")];

  for (const row of walking) {
    const key = `${row.state} ${row.error === undefined}`;

    if (!rows.has(key)) {
      rows.set(key, row);
      walking.push(
        ...representatives.flatMap((event) => {
          const { next } = go(row, event);

          return next === "removed" ? [] : [next];
        })
      );
    }
  }

  return [...rows.values()];
};

describe("the chart", () => {
  it("takes every event from every leaf where its table says, and writes nothing for one the table doesn't name", () => {
    const table = copyChart.leaves.flatMap((state) => {
      const row = rowAt(state);

      return names.map((edge) => {
        const event = events[edge];
        const { next } = go(row, event);

        return {
          state,
          edge,
          chart: next === row ? undefined : leafOf(row, event),
          named: edges[state][edge],
        };
      });
    });

    expect(table).toHaveLength(copyChart.leaves.length * names.length);
    expect(table.filter(({ chart, named }) => chart !== named)).toStrictEqual(
      []
    );
  });

  it("in every walk a transition's only effect is ending an actor no row has, as the row goes, and a leaf that doesn't take an event hands back the snapshot it was given, which is how applied tells", () => {
    const steps = fixtures.flatMap(({ row, op }) =>
      representatives.map((event) => {
        let effects: readonly unknown[] = [];
        let same = false;

        const { next } = applied(
          {
            ...copyChart,
            transition: (before, sent) => {
              const [moved, ...rest] = copyChart.transition(before, sent);

              effects = rest.flat();
              same = moved === before;

              return [moved, ...rest];
            },
          },
          row,
          event,
          op
        );

        return { effects, same, next, row };
      })
    );

    const ending: readonly unknown[] = [
      expect.objectContaining({ type: "@xstate.terminate" }),
    ];

    expect(steps.some(({ next }) => next === "removed")).toBe(true);
    expect(steps.some(({ same }) => same)).toBe(true);
    expect(steps.map(({ effects }) => effects)).toStrictEqual(
      steps.map(({ next }) => (next === "removed" ? ending : []))
    );
    expect(
      steps.filter(({ same, next, row }) => same !== (next === row))
    ).toStrictEqual([]);
  });

  it("reaches every leaf, with these events from a publication", () => {
    const reached = adjacencyMapToArray(
      getAdjacencyMap(copy, {
        input: copyFacts(),
        events: [...representatives],
      })
    ).map(({ nextState }) => nextState);

    expect(
      copyChart.leaves.filter(
        (leaf) => !reached.some((state) => state.matches(leaf))
      )
    ).toStrictEqual([]);
    expect(reached.some(({ status }) => status === "done")).toBe(true);
  });

  it("has a leaf for each row the table names, and no other", () => {
    expect([...copyChart.leaves].toSorted()).toStrictEqual(
      Object.keys(phases).toSorted()
    );
    expect(
      leavesOf(copy).filter(
        (leaf) => !copyChart.leaves.some((row) => row === leaf)
      )
    ).toStrictEqual(["gone"]);
  });

  it("a failure still clearing its disk has the failed phase", () => {
    expect(
      copyChart.leaves.filter(
        (state) => copyChart.phaseOf(state) !== phases[state]
      )
    ).toStrictEqual([]);
  });

  it("a leaf is followed exactly when it has a step, and a rest moves to another leaf only by a request, or when a host reports a disk unavailable", () => {
    expect(
      copyChart.leaves.filter(
        (state) =>
          (copyChart.activityOf(state) === "follow") !==
          (copyChart.metaOf(state).step !== undefined)
      )
    ).toStrictEqual([]);
    expect(
      copyChart.leaves.filter((state) => copyChart.activityOf(state) === "none")
    ).toStrictEqual(["ready", "unavailable", "failed"]);
    expect(
      Object.entries(edges).filter(
        ([state, taken]) =>
          (state === "ready" ||
            state === "unavailable" ||
            state === "failed") &&
          Object.entries(taken).some(
            ([edge, to]) =>
              edge !== "removal" && edge !== "vanished" && to !== state
          )
      )
    ).toStrictEqual([]);
  });

  it("a ready copy its host no longer holds fails with what the host said, and one on another host is kept", () => {
    const ready = rowAt("ready", {
      handle: { _tag: "local", value: Handle.make("ckpt-1") },
    });

    expect(after(ready, vanished)).toMatchObject({
      state: "unavailable",
      error: { _tag: "Missing", copy: "snap" },
    });
    expect(go(ready, { ...vanished, host: "other" }).next).toBe(ready);
  });

  it("a publication shares its machine and owns the copy, and a delete owns it alone", () => {
    const self = { resource: "copy", name: "snap", mode: "own" };

    expect(
      applied(copyChart, rowAt("publishing.due"), read, undefined).begin
    ).toStrictEqual({
      id: "new",
      kind: "publish",
      resource: "copy",
      name: "snap",
      host: "linux",
      boot: "fresh",
      leases: [{ resource: "machine", name: "dev", mode: "share" }, self],
    });
    expect(
      clearing.map((state) => {
        const begun = applied(copyChart, rowAt(state), read, undefined);

        return [begun.begin?.kind, begun.begin?.leases];
      })
    ).toStrictEqual(clearing.map(() => ["deleteCopy", [self]]));
  });
});

describe("a delete", () => {
  it("during a publication lets the step drain, keeping its operation, then runs the delete whatever it reported", () => {
    const publish = copyFlight("publish");

    const draining = applied(
      copyChart,
      rowAt("publishing.sent"),
      removal,
      publish
    );

    expect(draining).toStrictEqual({
      next: rowAt("deleting.draining"),
      finish: false,
    });

    expect(
      [done, failed, cancelled, gone].map((ending) =>
        applied(copyChart, rowAt("deleting.draining"), ending, publish)
      )
    ).toStrictEqual(
      [done, failed, cancelled, gone].map(() => ({
        next: rowAt("deleting.due"),
        finish: true,
      }))
    );
  });

  it("during a publication keeps the handle the publication reported, so the delete removes what it made", () => {
    const handle = { _tag: "local", value: Handle.make("copy-made") } as const;

    expect(
      applied(
        copyChart,
        rowAt("deleting.draining"),
        { ...done, handle },
        copyFlight("publish")
      )
    ).toStrictEqual({
      next: rowAt("deleting.due", { handle }),
      finish: true,
    });
  });

  it("while a discard's delete runs takes that delete as its own, and drops the publication's error", () => {
    const row = rowAt("discarding.sent", { error: earlier });
    const running = copyFlight("deleteCopy");

    expect(applied(copyChart, row, removal, running)).toStrictEqual({
      next: rowAt("deleting.sent"),
      finish: false,
    });
  });

  it("clears the error any step left, and one asked again tries at once", () => {
    expect(after(rowAt("discarding.held", { error }), removal)).toStrictEqual(
      rowAt("deleting.due")
    );
    expect(after(rowAt("deleting.held", { error }), removal)).toStrictEqual(
      rowAt("deleting.due")
    );
  });

  it("that fails says why and holds for the recheck, and a read tries again", () => {
    const held = after(rowAt("deleting.sent"), failed);

    expect(held).toStrictEqual(rowAt("deleting.held", { error }));
    expect(after(held, read)).toStrictEqual(rowAt("deleting.sent", { error }));
    expect(copyChart.activityOf(held.state)).toBe("recheck");
  });

  it("asked again while a held delete tries once more drops that delete's error, or a wait on it would end there", () => {
    const stale = rowsFromAPublication().filter(
      ({ state, error: left }) =>
        state.startsWith("deleting.") &&
        state !== "deleting.held" &&
        left !== undefined
    );

    expect(stale.map(({ state }) => state).toSorted()).toStrictEqual([
      "deleting.due",
      "deleting.sent",
    ]);
    expect(stale.map((row) => after(row, removal))).toStrictEqual(
      stale.map(({ state }) => rowAt(state))
    );
  });
});

describe("a publication", () => {
  it("stores its handle in the write that finishes its operation, so its machine's lease holds until a row has the handle", () => {
    const handle = { _tag: "local", value: Handle.make("copy-made") } as const;

    expect(
      applied(
        copyChart,
        rowAt("publishing.sent"),
        { ...done, handle },
        copyFlight("publish")
      )
    ).toStrictEqual({ next: rowAt("ready", { handle }), finish: true });
  });

  it.each([
    ["failed", failed],
    ["cut short", cancelled],
    ["lost", gone],
  ])("%s keeps its error and clears what it left", (_, ending) => {
    expect(after(rowAt("publishing.sent"), ending)).toStrictEqual(
      rowAt("discarding.due", { error })
    );
  });

  it.each([
    ["failed", "failed"],
    ["cut short", "cancelled"],
  ] as const)(
    "%s when its host cleared what it began rests failed at once, as a delete would find nothing",
    (_, status) => {
      expect(
        applied(
          copyChart,
          rowAt("publishing.sent"),
          { type: "reported", status, error, cleared: true },
          copyFlight("publish")
        )
      ).toStrictEqual({
        next: rowAt("failed", { error }),
        finish: true,
      });
    }
  );

  it("rests failed once what it left has gone, with its own error", () => {
    expect(
      after(rowAt("discarding.sent", { error: earlier }), done)
    ).toStrictEqual(rowAt("failed", { error: earlier }));
  });

  it("keeps its own error when clearing fails, and holds for the recheck", () => {
    expect(
      after(rowAt("discarding.sent", { error: earlier }), failed)
    ).toStrictEqual(rowAt("discarding.held", { error: earlier }));
  });

  it("clears again when that clearing was lost or cut short", () => {
    expect(
      [gone, cancelled].map((ending) =>
        after(rowAt("discarding.sent", { error: earlier }), ending)
      )
    ).toStrictEqual(
      [gone, cancelled].map(() => rowAt("discarding.due", { error: earlier }))
    );
  });
});
