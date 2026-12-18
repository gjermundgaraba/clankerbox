import { setup, types } from "xstate";
import type { InferEvents } from "xstate";

import { chartOf, deletingRegion, undoingRegion } from "./chart.ts";
import type {
  LeafMeta,
  LeafOf,
  Read as Begins,
  Stated,
  TopOf,
} from "./chart.ts";
import type {
  Facts,
  MachinePhase,
  MachineState,
  OperationOn,
} from "./store.ts";

export type Wish = Facts["desired"];

export type Asked = Wish | "deleted";

type HostError = NonNullable<Facts["error"]>;

type Sizes = Pick<Facts, "cpu" | "memoryMiB" | "diskGiB">;

type Handle = NonNullable<Facts["handle"]>;

type Unasked = NonNullable<Facts["unasked"]>;

export interface Outcome {
  readonly handle?: Handle;
  readonly sizes?: Pick<Facts, "cpu" | "memoryMiB" | "diskGiB">;
  readonly prepared?: true;
  readonly stoppedForResize?: true;
  readonly reservedMiB?: number;
}

export type Fallback =
  | Pick<Facts, "host" | "instance" | "runtime">
  | Extract<HostError, { readonly _tag: "TransferFailed" }>;

export interface Read extends Begins {
  readonly seen: MachineState;
  readonly at: Unasked["at"];
  readonly stoppedUnasked: HostError;
}

export interface Done {
  readonly status: "done";
  readonly outcome: Outcome;
  readonly at: NonNullable<Facts["undoneAt"]>;
  readonly fallback?: Fallback;
}

export interface NotDone {
  readonly status: "failed" | "cancelled";
  readonly outcome: Outcome;
  readonly error: HostError;
}

const events = {
  ask: types<{ readonly desired: Wish }>(),
  resize: types<{ readonly sizes: Sizes }>(),
  delete: types<object>(),
  read: types<Read>(),
  ran: types<{ readonly handle: Handle }>(),
  reported: types<Done | NotDone>(),
  lost: types<{ readonly error: HostError }>(),
};

export type MachineEvent = InferEvents<typeof events>;

interface On<T extends MachineEvent["type"]> {
  readonly context: Facts;
  readonly event: Extract<MachineEvent, { readonly type: T }>;
}

export const wants = (
  kind: OperationOn<"machine">["kind"],
  desired: Asked
): boolean => {
  switch (kind) {
    case "make": {
      return desired !== "deleted";
    }

    case "start": {
      return desired === "running";
    }

    case "stop": {
      return desired === "stopped";
    }

    case "remove":
    case "resize": {
      return true;
    }
  }
};

const asked = ({ context, event }: On<"ask">) => ({
  desired: event.desired,
  error: undefined,
  prepared: event.desired === "running" ? false : context.prepared,
});

const changes = {
  ask: (args: On<"ask">) =>
    ({
      target: "#machine.made.observing",
      context: asked(args),
    }) as const,
  resize: ({ event }: On<"resize">) =>
    ({
      target: "#machine.made.observing",
      context: { resize: event.sizes, error: undefined },
    }) as const,
};

const ran = ({ event }: On<"ran">) => ({ context: { handle: event.handle } });

const reservation = (context: Facts, outcome: Outcome) => {
  if (outcome.reservedMiB !== undefined) {
    return Math.max(
      context.reservedMiB ?? context.memoryMiB,
      outcome.reservedMiB
    );
  }

  return outcome.sizes === undefined ? context.reservedMiB : undefined;
};

const told = (context: Facts, { outcome }: On<"reported">["event"]) => ({
  handle: outcome.handle ?? context.handle,
  ...outcome.sizes,
  reservedMiB: reservation(context, outcome),
});

const ended =
  (done: Pick<Facts, "prepared">) =>
  ({ context, event }: On<"reported">) => {
    if (event.status === "failed") {
      return {
        target: "#machine.made.failed",
        context: { ...told(context, event), error: event.error },
      } as const;
    }

    return {
      target: "#machine.made.observing",
      context: {
        ...told(context, event),
        ...(event.status === "done" ? done : {}),
      },
    } as const;
  };

const decided = ({ context, event }: On<"read">) => {
  const { desired, prepared, resize } = context;
  const { seen } = event;

  if (seen === "unknown") {
    return;
  }

  if (seen === "missing") {
    return {
      target: "#machine.made.lost",
      context: { resize: undefined, booting: false },
    } as const;
  }

  if (resize !== undefined) {
    return {
      target: "#machine.made.stepping.resizing",
      context: { desired: seen === "stopped" ? "stopped" : desired },
    } as const;
  }

  if (desired === "stopped") {
    if (seen === "stopped") {
      return { target: "#machine.made.settled" } as const;
    }

    return { target: "#machine.made.stepping.stopping" } as const;
  }

  if (seen !== "running" || !prepared) {
    return seen === "stopped"
      ? ({
          target: "#machine.made.stepping.starting",
          context: { booting: true },
        } as const)
      : ({ target: "#machine.made.stepping.starting" } as const);
  }

  return { target: "#machine.made.settled" } as const;
};

const noticed = (atRest: boolean) => (args: On<"read">) => {
  const { context, event } = args;
  const { seen, at } = event;
  const next = decided(args);
  const started = atRest && seen === "running" && context.desired !== "running";

  const what: Unasked["what"] | undefined = (() => {
    if (next?.target === "#machine.made.lost") {
      return "lost";
    }

    if (started) {
      return "started";
    }

    const wasRunning =
      atRest || (context.prepared && context.resize === undefined);

    return seen === "stopped" && context.desired === "running" && wasRunning
      ? "stopped"
      : undefined;
  })();

  const facts = {
    ...(next !== undefined && "context" in next ? next.context : {}),
    ...(started ? { boots: context.boots + 1 } : {}),
    ...(what === undefined ? {} : { unasked: { what, at } }),
  };

  if (what === "stopped") {
    return {
      target: "#machine.made.failed",
      context: {
        unasked: facts.unasked,
        error: event.stoppedUnasked,
      },
    } as const;
  }

  if (next !== undefined) {
    return { target: next.target, context: facts };
  }

  return what === undefined ? undefined : { context: facts };
};

const fromLost = (args: On<"read">) => {
  const next = noticed(true)(args);

  return next?.target === "#machine.made.lost" ? { target: next.target } : next;
};

export const machine = setup({
  schemas: {
    context: types<Facts>(),
    input: types<Facts>(),
    meta: types<LeafMeta<MachinePhase, "machine">>(),
    events,
  },
}).createMachine({
  id: "machine",
  context: ({ input }) => input,
  initial: "making",
  states: {
    making: {
      initial: "due",
      on: {
        delete: { target: "#machine.deleting.due" },
      },
      states: {
        due: {
          meta: { phase: "observing", activity: "read" },
          on: { read: { target: "sent" } },
        },
        sent: {
          meta: { phase: "creating", step: "make", activity: "follow" },
          on: {
            ran,
            reported: ({ context, event }) =>
              event.status === "done"
                ? {
                    target: "#machine.made.observing",
                    context: {
                      ...told(context, event),
                      prepared: event.outcome.prepared === true,
                      boots: 1,
                    },
                  }
                : {
                    target: "#machine.undoing.due",
                    context: { ...told(context, event), error: event.error },
                  },
            lost: ({ event }) => ({
              target: "#machine.undoing.due",
              context: { error: event.error },
            }),
            delete: { target: "#machine.deleting.draining" },
          },
        },
      },
    },
    made: {
      initial: "observing",
      on: {
        delete: { target: "#machine.deleting.due" },
      },
      states: {
        observing: {
          meta: { phase: "observing", activity: "read" },
          on: { read: noticed(false) },
        },
        settled: {
          meta: { phase: "settled", activity: "recheck" },
          on: { ...changes, read: noticed(true) },
        },
        lost: {
          meta: { phase: "lost", activity: "recheck" },
          on: { ...changes, read: fromLost },
        },
        failed: { meta: { phase: "failed", activity: "none" }, on: changes },
        stepping: {
          initial: "starting",
          on: {
            delete: { target: "#machine.deleting.draining" },
            lost: { target: "#machine.made.observing" },
          },
          states: {
            starting: {
              meta: { phase: "starting", step: "start", activity: "follow" },
              on: {
                reported: (args) => {
                  const { context, event } = args;
                  const next = ended({ prepared: true })(args);

                  return {
                    ...next,
                    context: {
                      ...next.context,
                      booting: false,
                      boots:
                        context.boots +
                        (event.status === "done" && context.booting ? 1 : 0),
                    },
                  };
                },
              },
            },
            stopping: {
              meta: { phase: "stopping", step: "stop", activity: "follow" },
              on: { reported: ended({ prepared: false }) },
            },
            resizing: {
              meta: { phase: "resizing", step: "resize", activity: "follow" },
              entry: () => ({
                context: { resize: undefined, prepared: false },
              }),
              on: {
                reported: ({ context, event }) =>
                  event.status === "failed"
                    ? {
                        target: "#machine.made.failed",
                        context: {
                          ...told(context, event),
                          error: event.error,
                        },
                      }
                    : {
                        target: "#machine.made.observing",
                        context: {
                          ...told(context, event),
                          desired:
                            event.status === "done" &&
                            event.outcome.stoppedForResize
                              ? context.desired
                              : "stopped",
                        },
                      },
              },
            },
          },
        },
      },
    },
    undoing: undoingRegion(
      "machine",
      "remove",
      { due: "observing", sent: "deleting", held: "failed" },
      ({ fallback, at }: Done) => {
        if (fallback === undefined || "_tag" in fallback) {
          return {
            target: "#machine.undone",
            context: {
              undoneAt: at,
              ...(fallback === undefined ? {} : { error: fallback }),
            },
          } as const;
        }

        return {
          target: "#machine.making.due",
          context: {
            ...fallback,
            error: undefined,
            handle: undefined,
          },
        } as const;
      }
    ),
    undone: {
      meta: { phase: "failed", activity: "none" },
      on: { delete: { target: "gone" } },
    },
    deleting: deletingRegion(
      "machine",
      "remove",
      { due: "observing", held: "failed" },
      {
        ran,
        reported: ({ context, event }: On<"reported">) =>
          ({ target: "due", context: told(context, event) }) as const,
      }
    ),
    gone: { type: "final" },
  },
});

export type Leaf = LeafOf<typeof machine>;

export type MachineRow = Stated<Facts, Leaf>;

export type Stage = TopOf<Leaf>;

export const machineChart = chartOf(
  machine,
  "machine",
  (row, kind, { id, boot }) => {
    const begun = {
      id,
      resource: "machine",
      name: row.name,
      host: row.host,
      boot,
      leases: [{ resource: "machine", name: row.name, mode: "own" }],
    } as const;

    if (kind !== "resize") {
      return { ...begun, kind };
    }

    if (row.resize === undefined) {
      throw new Error(`a resize of ${row.name} began with nothing owed`);
    }

    return { ...begun, kind, to: row.resize };
  }
);

export const desiredOf = ({
  state,
  desired,
}: Pick<MachineRow, "state" | "desired">): Asked =>
  machineChart.stageOf(state) === "deleting" ? "deleted" : desired;
