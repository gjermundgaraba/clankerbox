import type { MachineState } from "@clankerbox/host-contract";
import type {
  Internal,
  Unreported,
  Usage,
} from "@gjermundgaraba/clankerbox-sdk";
import { Cause, DateTime, Effect } from "effect";
import type { Duration } from "effect";

import { unread } from "./hosts.ts";
import type { Fresh, Interface as Hosts } from "./hosts.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { readStates } from "./machine-view.ts";
import { charged, mayHoldVm } from "./steps.ts";
import type { Interface as Store } from "./store.ts";

export interface CapacityRead {
  readonly usage: readonly Usage[];
  readonly unreported: readonly Unreported[];
}

export const capacity = (
  store: Store,
  hosts: Hosts
): Effect.Effect<CapacityRead, Internal> =>
  Effect.gen(function* () {
    const reached = yield* hosts.reachAll;
    const rows = yield* store.machines;
    const unreported: Unreported[] = [];

    const unreportedBy = (
      host: string,
      problem: { readonly _tag: string; readonly message: string }
    ) => {
      unreported.push({
        host,
        state: unread(problem),
        problem: problem.message,
      });
    };

    const usage = yield* Effect.forEach(
      reached,
      ({ member, info, problem }) => {
        if (info === undefined) {
          unreportedBy(member.id, problem);

          return Effect.succeed<Usage[]>([]);
        }

        return hosts
          .call(member.id, (api) =>
            api.readCapacity({
              machines: rows
                .filter((found) => found.host === member.id && mayHoldVm(found))
                .map(charged),
            })
          )
          .pipe(
            Effect.map((readings) =>
              readings.map((reading): Usage => ({
                host: member.id,
                ...reading,
              }))
            ),
            Effect.catch((error) =>
              Effect.sync((): Usage[] => {
                unreportedBy(member.id, error);

                return [];
              })
            )
          );
      },
      { concurrency: "unbounded" }
    );

    return { usage: usage.flat(), unreported };
  });

export const recheckHosts = (
  store: Store,
  hosts: Hosts,
  failedRowsLast: Duration.Duration
): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* hosts.reachAll;

    const now = yield* DateTime.now;

    yield* store.expire(DateTime.subtractDuration(now, failedRowsLast));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError(`the recheck failed:\n${Cause.pretty(cause)}`)
    )
  );

export interface Swept extends Pick<MachineRow, "instance" | "revision"> {
  readonly info: Fresh;
  readonly seen: MachineState | undefined;
}

export const sweep = (
  hosts: Hosts,
  rows: readonly MachineRow[],
  each: (found: MachineRow, swept: Swept) => Effect.Effect<void>
): Effect.Effect<void> =>
  Effect.forEach(
    Map.groupBy(rows, ({ host }) => host),
    ([host, onHost]) =>
      Effect.gen(function* () {
        const info = yield* hosts.read(host);

        const made = onHost.filter(
          ({ state }) => machineChart.stageOf(state) === "made"
        );

        const unmade = onHost.filter(
          ({ state }) => machineChart.stageOf(state) !== "made"
        );

        const deliver = (found: MachineRow, seen?: MachineState) =>
          each(found, {
            instance: found.instance,
            revision: found.revision,
            info,
            seen,
          });

        yield* Effect.forEach(unmade, (found) => deliver(found), {
          discard: true,
        });

        const read = yield* readStates(hosts, made);

        yield* Effect.forEach(
          made,
          (found) => {
            const seen = read.get(found.name);

            return seen === undefined ? Effect.void : deliver(found, seen);
          },
          { discard: true }
        );
      }).pipe(Effect.ignore),
    { concurrency: "unbounded", discard: true }
  );
