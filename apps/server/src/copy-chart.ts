import { setup, types } from "xstate";
import type { InferEvents } from "xstate";

import { chartOf, deletingRegion, undoingRegion } from "./chart.ts";
import type { LeafMeta, LeafOf, Read, Stated } from "./chart.ts";
import type { CopyFacts, Lease, OperationOn, ShownPhase } from "./store.ts";

type HostError = NonNullable<CopyFacts["error"]>;

type Handle = NonNullable<CopyFacts["handle"]>;

export interface Done {
  readonly status: "done";
  readonly at: NonNullable<CopyFacts["failedAt"]>;
  readonly handle?: Handle;
}

export interface NotDone {
  readonly status: "failed" | "cancelled";
  readonly error: HostError;
  readonly at: Done["at"];
  readonly handle?: Handle;
  readonly cleared: boolean;
}

export interface CopyRead extends Read {
  readonly at: Done["at"];
}

const events = {
  delete: types<object>(),
  read: types<CopyRead>(),
  reported: types<Done | NotDone>(),
  lost: types<{ readonly error: HostError }>(),
  refused: types<{ readonly error: HostError; readonly at: Done["at"] }>(),
  missing: types<{
    readonly host: string;
    readonly error: HostError;
    readonly at: Done["at"];
  }>(),
};

export type CopyEvent = InferEvents<typeof events>;

export const copy = setup({
  schemas: {
    context: types<CopyFacts>(),
    input: types<CopyFacts>(),
    meta: types<LeafMeta<ShownPhase, "copy">>(),
    events,
  },
}).createMachine({
  id: "copy",
  context: ({ input }) => input,
  initial: "publishing",
  states: {
    publishing: {
      initial: "due",
      states: {
        due: {
          meta: { phase: "publishing", activity: "read" },
          on: {
            read: { target: "sent" },
            refused: ({ event }) => ({
              target: "#copy.failed",
              context: { error: event.error, failedAt: event.at },
            }),
            delete: { target: "#copy.deleting.due" },
          },
        },
        sent: {
          meta: { phase: "publishing", step: "publish", activity: "follow" },
          on: {
            reported: ({ context, event }) => {
              const handle = event.handle ?? context.handle;

              if (event.status === "done") {
                return {
                  target: "#copy.ready",
                  context: { handle },
                };
              }

              const { error, at, cleared } = event;

              return cleared
                ? {
                    target: "#copy.failed",
                    context: { error, failedAt: at },
                  }
                : {
                    target: "#copy.discarding.due",
                    context: { error, handle },
                  };
            },
            lost: ({ event }) => ({
              target: "#copy.discarding.due",
              context: { error: event.error },
            }),
            delete: { target: "#copy.deleting.draining" },
          },
        },
      },
    },
    ready: {
      meta: { phase: "ready", activity: "none" },
      on: {
        delete: { target: "#copy.deleting.due" },
        missing: ({ context, event }) =>
          event.host === context.host
            ? {
                target: "#copy.failed",
                context: { error: event.error, failedAt: event.at },
              }
            : undefined,
      },
    },
    discarding: undoingRegion(
      "copy",
      "deleteCopy",
      { due: "failed", sent: "failed", held: "failed" },
      ({ at }: Done) =>
        ({ target: "#copy.failed", context: { failedAt: at } }) as const
    ),
    deleting: deletingRegion(
      "copy",
      "deleteCopy",
      { due: "deleting", held: "deleting" },
      {
        reported: ({
          context,
          event,
        }: {
          readonly context: CopyFacts;
          readonly event: Done | NotDone;
        }) =>
          ({
            target: "due",
            context: { handle: event.handle ?? context.handle },
          }) as const,
      }
    ),
    failed: {
      meta: { phase: "failed", activity: "none" },
      on: { delete: { target: "gone" } },
    },
    gone: { type: "final" },
  },
});

export type Leaf = LeafOf<typeof copy>;

export type CopyRow = Stated<CopyFacts, Leaf>;

export const heldCopy = (
  records: readonly CopyRow[],
  build: string,
  host: string
): CopyRow | undefined =>
  records.find((record) => record.build === build && record.host === host);

const leasesOf = (
  row: CopyRow,
  kind: OperationOn<"copy">["kind"]
): readonly Lease[] => {
  const self: Lease = { resource: "copy", name: row.name, mode: "own" };

  if (kind === "publish") {
    return [{ resource: "machine", name: row.machine, mode: "share" }, self];
  }

  return [self];
};

export const copyChart = chartOf(copy, "copy", (row, kind, { id, boot }) => ({
  id,
  kind,
  resource: "copy",
  name: row.name,
  host: row.host,
  boot,
  leases: leasesOf(row, kind),
}));
