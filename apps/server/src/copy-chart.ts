import { setup, types } from "xstate";
import type { InferEvents } from "xstate";

import { chartOf, deletingRegion, undoingRegion } from "./chart.ts";
import type { LeafMeta, LeafOf, Read, Stated } from "./chart.ts";
import type { CopyFacts, Lease, OperationOn, ShownPhase } from "./store.ts";

type HostError = NonNullable<CopyFacts["error"]>;

type Handle = NonNullable<CopyFacts["handle"]>;

export interface Done {
  readonly status: "done";
  readonly handle?: Handle;
}

export interface NotDone {
  readonly status: "failed" | "cancelled";
  readonly error: HostError;
  readonly handle?: Handle;
  readonly cleared: boolean;
}

const events = {
  delete: types<object>(),
  read: types<Read & { readonly executor?: string; readonly scope?: string }>(),
  reported: types<Done | NotDone>(),
  lost: types<{ readonly error: HostError }>(),
  missing: types<{
    readonly host: string;
    readonly error: HostError;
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
            read: ({ context, event }) => ({
              target: "sent",
              context: {
                handle:
                  event.scope === undefined
                    ? undefined
                    : ({
                        _tag: "reserved",
                        instance: context.instance,
                        scope: event.scope,
                      } as const),
              },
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

              const { error, cleared } = event;

              return cleared
                ? {
                    target: "#copy.failed",
                    context: { error },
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
          event.host === context.host &&
          (context.handle === undefined || context.handle._tag === "local")
            ? {
                target: "#copy.unavailable",
                context: { error: event.error },
              }
            : undefined,
      },
    },
    unavailable: {
      meta: { phase: "failed", activity: "none" },
      on: { delete: { target: "#copy.deleting.due" } },
    },
    discarding: undoingRegion(
      "copy",
      "deleteCopy",
      { due: "failed", sent: "failed", held: "failed" },
      () => ({ target: "#copy.failed" }) as const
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

export const copyChart = chartOf(
  copy,
  "copy",
  (row, kind, { id, boot, executor }) => ({
    id,
    kind,
    resource: "copy",
    name: row.name,
    host: executor ?? row.host,
    boot,
    leases: leasesOf(row, kind),
  })
);
