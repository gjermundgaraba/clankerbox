import { setup, transition, types } from "xstate";
import type { InferEvents, SnapshotFrom } from "xstate";

import { deletingRegion, rowLeavesOf, undoingRegion } from "./chart.ts";
import type { Chart, LeafMeta, LeafOf, Read, Stated } from "./chart.ts";
import type {
  CheckpointFacts,
  Lease,
  OperationOn,
  ShownPhase,
} from "./store.ts";

type HostError = NonNullable<CheckpointFacts["error"]>;

type Handle = NonNullable<CheckpointFacts["handle"]>;

export interface Done {
  readonly status: "done";
  readonly at: NonNullable<CheckpointFacts["failedAt"]>;
  readonly handle?: Handle;
  readonly pin?: NonNullable<CheckpointFacts["pin"]>;
}

export interface NotDone {
  readonly status: "failed" | "cancelled";
  readonly error: HostError;
  readonly at: Done["at"];
  readonly handle?: Handle;
  readonly cleared: boolean;
}

export interface CheckpointRead extends Read {
  readonly awaiting: boolean;
}

const events = {
  delete: types<object>(),
  read: types<CheckpointRead>(),
  reported: types<Done | NotDone>(),
  lost: types<{ readonly error: HostError }>(),
  missing: types<{
    readonly host: string;
    readonly error: HostError;
    readonly at: Done["at"];
  }>(),
};

export type CheckpointEvent = InferEvents<typeof events>;

export const checkpoint = setup({
  schemas: {
    context: types<CheckpointFacts>(),
    input: types<CheckpointFacts>(),
    meta: types<LeafMeta<ShownPhase, "checkpoint">>(),
    events,
  },
}).createMachine({
  id: "checkpoint",
  context: ({ input }) => input,
  initial: "capturing",
  states: {
    capturing: {
      initial: "due",
      states: {
        due: {
          meta: { phase: "capturing", activity: "read" },
          on: {
            read: ({ event }) =>
              event.awaiting ? undefined : { target: "sent" },
            delete: { target: "#checkpoint.deleting.due" },
          },
        },
        sent: {
          meta: { phase: "capturing", step: "capture", activity: "follow" },
          on: {
            reported: ({ context, event }) => {
              const handle = event.handle ?? context.handle;

              if (event.status === "done") {
                return {
                  target: "#checkpoint.ready",
                  context: { handle, pin: event.pin ?? context.pin },
                };
              }

              const { error, at, cleared } = event;

              return cleared
                ? {
                    target: "#checkpoint.failed",
                    context: { error, failedAt: at },
                  }
                : {
                    target: "#checkpoint.discarding.due",
                    context: { error, handle },
                  };
            },
            lost: ({ event }) => ({
              target: "#checkpoint.discarding.due",
              context: { error: event.error },
            }),
            delete: { target: "#checkpoint.deleting.draining" },
          },
        },
      },
    },
    ready: {
      meta: { phase: "ready", activity: "none" },
      on: {
        delete: { target: "#checkpoint.deleting.due" },
        missing: ({ context, event }) =>
          event.host === context.host
            ? {
                target: "#checkpoint.failed",
                context: { error: event.error, failedAt: event.at },
              }
            : undefined,
      },
    },
    discarding: undoingRegion(
      "checkpoint",
      "deleteCheckpoint",
      { due: "failed", sent: "failed", held: "failed" },
      ({ at }: Done) =>
        ({ target: "#checkpoint.failed", context: { failedAt: at } }) as const
    ),
    deleting: deletingRegion(
      "checkpoint",
      "deleteCheckpoint",
      { due: "deleting", held: "deleting" },
      {
        reported: ({
          context,
          event,
        }: {
          readonly context: CheckpointFacts;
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

export type Leaf = LeafOf<typeof checkpoint>;

export type CheckpointRow = Stated<CheckpointFacts, Leaf>;

export const { leaves, metaOf, phaseOf, activityOf, stageOf } = rowLeavesOf<
  Leaf,
  ShownPhase,
  "checkpoint"
>(checkpoint);

export const fromBuild = ({ build }: Pick<CheckpointRow, "build">): boolean =>
  build !== undefined;

export const heldCopy = (
  records: readonly CheckpointRow[],
  build: string,
  host: string
): CheckpointRow | undefined =>
  records.find((record) => record.build === build && record.host === host);

const leasesOf = (
  row: CheckpointRow,
  kind: OperationOn<"checkpoint">["kind"]
): readonly Lease[] => {
  const self: Lease = { resource: "checkpoint", name: row.name, mode: "own" };

  if (kind === "capture") {
    return [{ resource: "machine", name: row.machine, mode: "share" }, self];
  }

  return [self];
};

export const checkpointChart: Chart<
  SnapshotFrom<typeof checkpoint>,
  Leaf,
  CheckpointEvent,
  "checkpoint"
> = {
  resolve: (value, context) => checkpoint.resolveState({ value, context }),
  transition: (snapshot, event) => transition(checkpoint, snapshot, event),
  leaves,
  metaOf,
  begins: (row, kind, { id, boot }) => ({
    id,
    kind,
    resource: "checkpoint",
    name: row.name,
    host: row.host,
    boot,
    leases: leasesOf(row, kind),
    to: undefined,
  }),
};
