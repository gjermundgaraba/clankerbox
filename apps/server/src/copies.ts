import { newId } from "@clankerbox/host-contract/traits";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import type { Conflict } from "@gjermundgaraba/clankerbox-sdk";
import { Context, DateTime, Effect, Layer, Option } from "effect";
import type { Scope, Duration } from "effect";

import { advancing } from "./chart.ts";
import { copyChart } from "./copy-chart.ts";
import type { CopyEvent, CopyRow } from "./copy-chart.ts";
import { driver, recording } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { Hosts, Unsent } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";
import { collect, poll } from "./operations.ts";
import type { TerminalReport } from "./operations.ts";
import { copyStep } from "./steps.ts";
import { forPending, originOf, Store } from "./store.ts";
import type { OperationOn } from "./store.ts";

export interface Interface {
  readonly publish: (
    machine: MachineRow,
    build: string
  ) => Effect.Effect<void, Internal | Conflict>;
  readonly discard: (name: string) => Effect.Effect<void, Internal>;
}

export class Copies extends Context.Service<Copies, Interface>()(
  "@clankerbox/server/Copies"
) {}

const reportedBy = (
  row: CopyRow,
  op: OperationOn<"copy">,
  { status, outcome, error }: TerminalReport
): CopyEvent => {
  const reserved = row.handle;

  const local =
    outcome.handle === undefined
      ? undefined
      : ({ _tag: "local", value: outcome.handle } as const);

  const handle = outcome.storage ?? local;

  if (op.kind === "publish" && status === "done") {
    const matches =
      reserved?._tag === "reserved"
        ? outcome.storage?.scope === reserved.scope &&
          outcome.storage.instance === row.instance
        : outcome.storage === undefined && outcome.handle !== undefined;

    if (!matches) {
      return {
        type: "lost",
        error: new Internal({
          message: "Save returned no matching verified snapshot",
        }),
      };
    }
  }

  const made = handle === undefined ? {} : { handle };

  return status === "failed" || status === "cancelled"
    ? {
        type: "reported",
        status,
        error:
          error?._tag === "TransferFailed"
            ? error
            : new Internal({
                message: `snapshot ${op.kind} failed (${error?._tag ?? status}); check the host`,
              }),
        cleared: outcome.cleared === true,
      }
    : {
        type: "reported",
        status,
        ...made,
      };
};

export const make = (settings: {
  readonly recheck: Duration.Duration;
}): Effect.Effect<Interface, Internal, Store | Hosts | Scope.Scope> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const hosts = yield* Hosts;

    const applying = advancing(store, copyChart);

    const refused = new Map<string, string>();

    const following = (
      record: CopyRow,
      op: OperationOn<"copy">,
      heard: Heard
    ) =>
      Effect.gen(function* () {
        if (heard.at === "running") {
          return;
        }

        yield* applying(
          record.name,
          heard.at === "ended"
            ? reportedBy(record, op, heard.report)
            : {
                type: "lost",
                error: new Internal({
                  message: `snapshot ${op.kind} could not be confirmed`,
                }),
              }
        );

        if (
          record.handle?._tag === "verified" &&
          op.kind === "deleteCopy" &&
          heard.at === "ended"
        ) {
          if (heard.report.status === "failed") {
            refused.set(record.name, op.host);
          } else if (heard.report.status === "done") {
            refused.delete(record.name);
          }
        }

        yield* collect(hosts, op);
      });

    const executor = Effect.fnUntraced(function* ({
      name,
      host,
      handle,
    }: CopyRow) {
      if (handle?._tag !== "verified") {
        return yield* hosts.read(host);
      }

      const { members } = yield* hosts.fleet.pipe(
        Effect.mapError(
          () =>
            new Unsent({
              host,
              message: "cannot read host membership for snapshot removal",
            })
        )
      );

      const after = refused.get(name);
      const start = members.findIndex(({ id }) => id === after) + 1;

      const ordered =
        start === 0
          ? members
          : [...members.slice(start), ...members.slice(0, start)];

      for (const member of ordered) {
        const info = yield* Effect.option(hosts.read(member.id));

        if (Option.isSome(info) && info.value.storageScope === handle.scope) {
          return info.value;
        }
      }

      return yield* new Unsent({
        host,
        message: "No host can access this snapshot for removal",
      });
    });

    const { drive } = yield* driver(settings.recheck, {
      chart: copyChart,
      find: store.findCopy,
      store,
      looking: (record) =>
        Effect.gen(function* () {
          const { boot, id, storageScope } = yield* executor(record);

          return yield* applying(record.name, {
            type: "read",
            boot,
            executor: id,
            ...(storageScope === undefined ? {} : { scope: storageScope }),
            id: newId(),
          });
        }),
      polling: (record, op) =>
        poll(hosts, op, {
          cut: false,
          step: copyStep(store, record, op),
        }),
      following,
    });

    yield* forPending(store, ({ output }) =>
      output !== undefined && copyChart.activityOf(output.state) !== "none"
        ? drive(output.name)
        : Effect.void
    );

    const remove = recording("copy", applying, drive);

    return {
      publish: Effect.fn("Copies.publish")(function* (
        machine: MachineRow,
        build: string
      ) {
        const name = `copy-${newId()}`;
        yield* store.insertCopy({
          name,
          instance: newId(),
          createdAt: yield* DateTime.now,
          machine: machine.name,
          host: machine.host,
          handle: undefined,
          origin: originOf(machine.source),
          platform: machine.platform,
          cpu: machine.cpu,
          memoryMiB: machine.memoryMiB,
          diskGiB: machine.diskGiB,
          state: "publishing.due",
          error: undefined,
          build,
        });
        yield* drive(name);
      }),
      discard: Effect.fn("Copies.discard")((name) =>
        remove(name, { type: "delete" }).pipe(
          Effect.catchTag("NotFound", () => Effect.void)
        )
      ),
    } satisfies Interface;
  });

export const layer = (settings: {
  readonly recheck: Duration.Duration;
}): Layer.Layer<Copies, Internal, Store | Hosts> =>
  Layer.effect(Copies, make(settings));
