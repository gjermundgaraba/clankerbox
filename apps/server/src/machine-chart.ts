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
  readonly sizes?: Pick<Facts, "cpu" | "memoryMiB"> & {
    readonly diskGiB?: number;
  };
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
  readonly unexpectedState: HostError;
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
  retry: types<object>(),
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

    case "start":
    case "startup": {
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

const changes = {
  ask: ({ event }: On<"ask">) =>
    ({
      target:
        event.desired === "running"
          ? "#machine.made.checkingStart"
          : "#machine.made.observing",
      context: { desired: event.desired, error: undefined },
    }) as const,
  retry: {
    target: "#machine.made.checkingRetry",
    context: { error: undefined },
  } as const,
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

  if (outcome.sizes === undefined) {
    return context.reservedMiB;
  }

  return outcome.sizes.diskGiB === undefined &&
    context.reservedMiB !== undefined
    ? outcome.sizes.memoryMiB
    : undefined;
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

const interrupted = ({ context: { startup } }: { context: Facts }) => ({
  context: {
    startup:
      startup !== undefined && startup.reason === undefined
        ? { ...startup, reason: { _tag: "refused" } as const }
        : startup,
  },
});

const checkpoint = ({
  context: { startup },
  event,
}: On<"reported" | "lost">) => {
  if (startup === undefined) {
    throw new Error("startup ended with no hook in flight");
  }

  if (event.type === "reported" && event.status === "done") {
    const [, next, ...rest] = startup.remaining;

    return {
      target: "#machine.made.observing",
      context: {
        startup:
          next === undefined
            ? undefined
            : { remaining: [next, ...rest] as const },
      },
    } as const;
  }

  const reason =
    event.type === "reported" &&
    event.status === "failed" &&
    event.error._tag === "ScriptFailed"
      ? event.error.reason
      : undefined;

  return {
    target: "#machine.made.observing",
    context: {
      startup: { ...startup, reason: reason ?? { _tag: "unconfirmed" } },
    },
  } as const;
};

const readFrom =
  (
    from: "checkingStart" | "checkingRetry" | "observing" | "settled" | "lost"
  ) =>
  ({ context, event }: On<"read">) => {
    const { desired, prepared, resize, startup } = context;
    const { seen, at } = event;
    const atRest = from === "settled" || from === "lost";

    if (seen === "unknown") {
      return;
    }

    if (seen === "missing") {
      if (from === "lost") {
        return;
      }

      return {
        target: "#machine.made.lost",
        context: {
          resize: undefined,
          booting: false,
          error: undefined,
          unasked: { what: "lost", at },
        },
      } as const;
    }

    if (
      seen === "restricted" &&
      (desired === "running" || resize !== undefined)
    ) {
      if (prepared && resize === undefined) {
        if (from === "settled") {
          return;
        }

        if (from === "checkingStart" || from === "checkingRetry") {
          return {
            target: "#machine.made.settled",
            context: { error: event.unexpectedState },
          } as const;
        }
      }

      return {
        target: "#machine.made.failed",
        context: {
          resize: undefined,
          booting: false,
          error: event.unexpectedState,
        },
      } as const;
    }

    if (
      seen === "stopped" &&
      desired === "running" &&
      (atRest ||
        from === "checkingRetry" ||
        (from === "observing" && prepared && resize === undefined))
    ) {
      return {
        target: "#machine.made.failed",
        context: {
          prepared: false,
          unasked: { what: "stopped", at },
          error: event.unexpectedState,
        },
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
        return from === "settled" && !prepared
          ? undefined
          : ({
              target: "#machine.made.settled",
              context: { prepared: false },
            } as const);
      }

      return {
        target: "#machine.made.stepping.stopping" as const,
        context: atRest
          ? {
              boots: context.boots + 1,
              unasked: { what: "started" as const, at },
            }
          : {},
      };
    }

    if (seen === "stopped") {
      return {
        target: "#machine.made.stepping.starting",
        context: { booting: true, prepared: false },
      } as const;
    }

    if (!prepared) {
      if (atRest) {
        return {
          target: "#machine.made.failed",
          context: { error: event.unexpectedState },
        } as const;
      }

      return { target: "#machine.made.stepping.starting" } as const;
    }

    if (
      startup !== undefined &&
      (from === "checkingRetry" ||
        (from === "observing" && startup.reason === undefined))
    ) {
      return {
        target: "#machine.made.stepping.startup",
        context: { startup: { remaining: startup.remaining } },
      } as const;
    }

    return from === "settled" && context.error === undefined
      ? undefined
      : ({
          target: "#machine.made.settled",
          context: { error: undefined },
        } as const);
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
        checkingStart: {
          meta: { phase: "observing", activity: "read" },
          on: { read: readFrom("checkingStart") },
        },
        checkingRetry: {
          meta: { phase: "observing", activity: "read" },
          on: { read: readFrom("checkingRetry") },
        },
        observing: {
          meta: { phase: "observing", activity: "read" },
          on: { read: readFrom("observing") },
        },
        settled: {
          meta: { phase: "settled", activity: "recheck" },
          on: { ...changes, read: readFrom("settled") },
        },
        lost: {
          meta: { phase: "lost", activity: "recheck" },
          entry: interrupted,
          on: { ...changes, read: readFrom("lost") },
        },
        failed: {
          meta: { phase: "failed", activity: "none" },
          entry: interrupted,
          on: changes,
        },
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
            startup: {
              meta: { phase: "starting", step: "startup", activity: "follow" },
              on: { reported: checkpoint, lost: checkpoint },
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
