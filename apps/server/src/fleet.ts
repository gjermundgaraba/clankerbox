import type { MachineState } from "@clankerbox/host-contract";
import type {
  CapacityReport,
  Host,
  Internal,
  Unreported,
  Usage,
} from "@gjermundgaraba/clankerbox-sdk";
import { Array as Arr, Cause, DateTime, Effect } from "effect";
import type { Duration } from "effect";

import { listed, probeConcurrency, unread } from "./hosts.ts";
import type { FreshBoot, Interface as Hosts, Reached } from "./hosts.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { readOn } from "./machine-view.ts";
import { charged, mayHoldVm } from "./steps.ts";
import type { Interface as Store } from "./store.ts";

const inventory = Effect.fnUntraced(function* (store: Store, hosts: Hosts) {
  const { members, revoked } = yield* hosts.fleet;

  const referenced =
    revoked.length === 0 ? undefined : yield* store.referencedHosts;

  const unavailable = revoked
    .filter((id) => referenced?.has(id) === true)
    .map((host): Unreported => ({
      host,
      state: "unreachable",
      problem: `Host ${host} is revoked but still referenced`,
    }));

  return { members, unavailable };
});

export const listHosts = Effect.fnUntraced(function* (
  store: Store,
  hosts: Hosts
) {
  const { members, unavailable } = yield* inventory(store, hosts);
  const reached = yield* hosts.reachAll(members);

  return [
    ...reached.map(listed),
    ...unavailable.map(({ host, state, problem }): Host => ({
      id: host,
      state,
      problem,
      bases: [],
    })),
  ];
});

export const capacity = (
  store: Store,
  hosts: Hosts
): Effect.Effect<CapacityReport, Internal> =>
  Effect.gen(function* () {
    const { members, unavailable } = yield* inventory(store, hosts);

    const rows = Map.groupBy(
      (yield* store.machines).filter(mayHoldVm),
      ({ host }) => host
    );

    const replies = yield* Effect.forEach(
      members,
      ({ id: host }) =>
        Effect.andThen(hosts.read(host), () =>
          hosts.call(host, (api) =>
            api.readCapacity({ machines: (rows.get(host) ?? []).map(charged) })
          )
        ).pipe(
          Effect.map((readings) =>
            readings.map((reading): Usage => ({ host, ...reading }))
          ),
          Effect.mapError((error): Unreported => ({
            host,
            state: unread(error),
            problem: error.message,
          })),
          Effect.result
        ),
      { concurrency: probeConcurrency }
    );

    const [usage, unreported] = Arr.separate(replies);

    return { usage: usage.flat(), unreported: [...unreported, ...unavailable] };
  });

interface Pass {
  readonly rows: readonly MachineRow[];
  readonly reached: readonly Reached[];
}

export const recheckHosts = (
  store: Store,
  hosts: Hosts,
  failedRowsLast: Duration.Duration
): Effect.Effect<Pass, Internal> =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* store
      .expire(DateTime.subtractDuration(now, failedRowsLast))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`expiry failed:\n${Cause.pretty(cause)}`)
        )
      );
    const rows = yield* store.machines;

    return {
      rows,
      reached: yield* hosts.reachAll((yield* hosts.fleet).members),
    };
  });

export interface Swept extends Pick<MachineRow, "instance" | "revision"> {
  readonly boot: FreshBoot;
  readonly seen: MachineState;
}

export const sweep = (
  hosts: Hosts,
  { rows, reached }: Pass,
  sweepId: number,
  each: (found: MachineRow, swept: Swept) => Effect.Effect<void>
): Effect.Effect<void> => {
  const resting = Map.groupBy(
    rows.filter(({ state }) => machineChart.activityOf(state) === "recheck"),
    ({ host }) => host
  );

  return Effect.forEach(
    reached,
    ({ member, info }) => {
      const onHost = resting.get(member.id);

      if (info === undefined || onHost === undefined) {
        return Effect.void;
      }

      const deliver = (found: MachineRow, seen: MachineState) =>
        each(found, {
          instance: found.instance,
          revision: found.revision,
          boot: info.boot,
          seen,
        });

      return Effect.gen(function* () {
        const made: MachineRow[] = [];

        for (const found of onHost) {
          if (machineChart.stageOf(found.state) === "made") {
            made.push(found);
          } else {
            yield* deliver(found, "unknown");
          }
        }

        const read = new Map(yield* readOn(hosts, member.id, made, sweepId));

        for (const found of made) {
          const seen = read.get(found.name);

          if (seen !== undefined) {
            yield* deliver(found, seen);
          }
        }
      });
    },
    { concurrency: probeConcurrency, discard: true }
  );
};
