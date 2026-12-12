import { transition } from "xstate";
import type {
  AnyStateMachine,
  EventFromLogic,
  EventObject,
  SnapshotFrom,
  StateValue,
} from "xstate";

import type { FreshBoot } from "./hosts.ts";
import type {
  AdvanceOf,
  Begin,
  Decision,
  Facts,
  Lease,
  OperationOn,
} from "./store.ts";

export type Activity = "read" | "follow" | "recheck" | "none";

export interface LeafMeta<Phase, K extends Lease["resource"]> {
  readonly phase: Phase;
  readonly step?: OperationOn<K>["kind"] | "any";
  readonly activity: Activity;
}

export type PathOf<Value> = Value extends string
  ? Value
  : { [K in keyof Value & string]: `${K}.${PathOf<Value[K]>}` }[keyof Value &
      string];

export type LeafOf<M extends AnyStateMachine> = Exclude<
  PathOf<SnapshotFrom<M>["value"]>,
  "gone"
>;

export type Stated<C, L> = C & { readonly state: L };

export interface Read {
  readonly boot: FreshBoot;
  readonly id: string;
}

type ReadOf<E> = Extract<E, { readonly type: "read" }>;

interface Snapshot<L> {
  readonly status: string;
  readonly context: { readonly name: string; readonly host: string };
  readonly matches: (leaf: L) => boolean;
}

export interface Chart<
  S extends Snapshot<L>,
  L extends string,
  E extends EventObject,
  K extends Lease["resource"],
> {
  readonly resource: K;
  readonly resolve: (value: StateValue, context: S["context"]) => S;
  readonly transition: (
    snapshot: S,
    event: E
  ) => readonly [after: S, ...effects: unknown[]];
  readonly leaves: readonly L[];
  readonly metaOf: (leaf: L) => LeafMeta<unknown, K>;
  readonly begins: (
    row: Stated<S["context"], L>,
    kind: OperationOn<K>["kind"],
    read: ReadOf<E>
  ) => Begin<OperationOn<K>>;
}

interface Failed {
  readonly status: "failed" | "cancelled";
  readonly error: NonNullable<Facts["error"]>;
}

interface Reported<D> {
  readonly event: D | Failed;
}

export const deletingRegion = <
  const Id extends Lease["resource"],
  const Phase extends string,
  const Draining extends object,
>(
  id: Id,
  step: OperationOn<Id>["kind"],
  phases: { readonly due: Phase; readonly held: Phase },
  draining: Draining
) =>
  ({
    initial: "due",
    entry: () => ({ context: { error: undefined } }),
    on: { delete: { context: { error: undefined } } },
    states: {
      draining: {
        meta: { phase: "deleting", step: "any", activity: "follow" },
        on: { lost: { target: "due" }, ...draining },
      },
      due: {
        meta: { phase: phases.due, activity: "read" },
        on: { read: { target: "sent" } },
      },
      sent: {
        meta: { phase: "deleting", step, activity: "follow" },
        on: {
          reported: ({ event }: Reported<{ readonly status: "done" }>) => {
            if (event.status === "done") {
              return { target: `#${id}.gone` } as const;
            }

            return event.status === "failed"
              ? ({ target: "held", context: { error: event.error } } as const)
              : ({ target: "due" } as const);
          },
          lost: { target: "due" },
        },
      },
      held: {
        meta: { phase: phases.held, activity: "recheck" },
        on: {
          read: { target: "sent" },
          delete: { target: "due", context: { error: undefined } },
        },
      },
    },
  }) as const;

export const undoingRegion = <
  const Id extends Lease["resource"],
  const Phase extends string,
  D extends { readonly status: "done" },
  const Done,
>(
  id: Id,
  step: OperationOn<Id>["kind"],
  phases: { readonly due: Phase; readonly sent: Phase; readonly held: Phase },
  done: (event: D) => Done
) =>
  ({
    initial: "due",
    on: { delete: { target: `#${id}.deleting.due` } },
    states: {
      due: {
        meta: { phase: phases.due, activity: "read" },
        on: { read: { target: "sent" } },
      },
      sent: {
        meta: { phase: phases.sent, step, activity: "follow" },
        on: {
          reported: ({ event }: Reported<D>) => {
            if (event.status === "done") {
              return done(event);
            }

            return event.status === "failed"
              ? ({ target: "held" } as const)
              : ({ target: "due" } as const);
          },
          lost: { target: "due" },
          delete: { target: `#${id}.deleting.sent` },
        },
      },
      held: {
        meta: { phase: phases.held, activity: "recheck" },
        on: { read: { target: "sent" } },
      },
    },
  }) as const;

const valueOf = (path: string): StateValue => {
  const dot = path.indexOf(".");

  return dot === -1
    ? path
    : { [path.slice(0, dot)]: valueOf(path.slice(dot + 1)) };
};

export const leavesOf = (
  machine: Pick<AnyStateMachine, "root">
): readonly string[] => {
  const under = (node: AnyStateMachine["root"]): readonly string[] =>
    Object.keys(node.states).length === 0
      ? [node.path.join(".")]
      : Object.values(node.states).flatMap(under);

  return under(machine.root);
};

export type TopOf<L> = L extends `${infer Top}.${string}` ? Top : L;

interface Charted<
  M extends AnyStateMachine,
  Phase,
  K extends Lease["resource"],
> {
  readonly getStateNodeById: (id: string) => {
    readonly meta?: LeafMeta<Phase, K> | undefined;
  };
  readonly resolveState: (config: {
    readonly value: StateValue;
    readonly context: SnapshotFrom<M>["context"];
  }) => SnapshotFrom<M>;
}

export const chartOf = <
  M extends AnyStateMachine,
  Phase,
  const K extends Lease["resource"],
>(
  machine: M & Charted<M, Phase, K>,
  resource: K,
  begins: Chart<SnapshotFrom<M>, LeafOf<M>, EventFromLogic<M>, K>["begins"]
) => {
  const charted: Charted<M, Phase, K> = machine;

  const metaOf = (leaf: LeafOf<M>): LeafMeta<Phase, K> => {
    const { meta } = charted.getStateNodeById(`${machine.id}.${leaf}`);

    if (meta === undefined) {
      throw new Error(`leaf ${leaf} has no meta`);
    }

    return meta;
  };

  const stages = Object.keys(machine.root.states).filter(
    (top): top is TopOf<LeafOf<M>> => top !== "gone"
  );

  const stageOf = (leaf: LeafOf<M>): TopOf<LeafOf<M>> => {
    const stage = stages.find(
      (top) => leaf === top || leaf.startsWith(`${top}.`)
    );

    if (stage === undefined) {
      throw new Error(`leaf ${leaf} is in no region`);
    }

    return stage;
  };

  return {
    resource,
    resolve: (
      value: StateValue,
      context: SnapshotFrom<M>["context"]
    ): SnapshotFrom<M> => charted.resolveState({ value, context }),
    transition: (snapshot: SnapshotFrom<M>, event: EventFromLogic<M>) =>
      transition<M>(machine, snapshot, event),
    leaves: leavesOf(machine).filter(
      (path): path is LeafOf<M> => path !== "gone"
    ),
    metaOf,
    begins,
    stageOf,
    phaseOf: (leaf: LeafOf<M>): Phase => metaOf(leaf).phase,
    activityOf: (leaf: LeafOf<M>): Activity => metaOf(leaf).activity,
  };
};

const isRead = <E extends EventObject>(event: E): event is ReadOf<E> =>
  event.type === "read";

export const applied = <
  S extends Snapshot<L>,
  L extends string,
  E extends EventObject,
  K extends Lease["resource"],
>(
  chart: Chart<S, L, E, K>,
  row: Stated<S["context"], L>,
  event: E,
  op: OperationOn<K> | undefined
): Decision<Stated<S["context"], L>, OperationOn<K>> => {
  const before = chart.resolve(valueOf(row.state), row);
  const [after] = chart.transition(before, event);

  if (after === before) {
    return { next: row, finish: false };
  }

  if (after.status === "done") {
    return { next: "removed", finish: op !== undefined };
  }

  const leaf = chart.leaves.find((path) => after.matches(path));

  if (leaf === undefined) {
    throw new Error(`${row.state} moved outside the leaves a row can hold`);
  }

  const next = { ...after.context, state: leaf };
  const { step } = chart.metaOf(leaf);

  if (op !== undefined) {
    return { next, finish: step === undefined };
  }

  if (step === undefined || step === "any") {
    return { next, finish: false };
  }

  if (!isRead(event)) {
    throw new Error(`a ${event.type} began a ${step} of ${row.name}`);
  }

  return {
    next,
    begin: chart.begins(row, step, event),
    finish: false,
  };
};

export const advancing =
  <
    S extends Snapshot<L>,
    L extends string,
    E extends EventObject,
    K extends Lease["resource"],
  >(
    store: NoInfer<{
      readonly advance: AdvanceOf<Stated<S["context"], L>, K>;
    }>,
    chart: Chart<S, L, E, K>,
    refusing?: (
      found: Stated<S["context"], L>,
      gone: Lease,
      event: NoInfer<E>
    ) => NoInfer<E>
  ) =>
  (name: string, event: E) =>
    store.advance(chart.resource, name, (found, op, gone) =>
      applied(
        chart,
        found,
        gone === undefined || refusing === undefined
          ? event
          : refusing(found, gone, event),
        op
      )
    );
