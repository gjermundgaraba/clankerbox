import type { Report } from "@clankerbox/host-contract";
import { newId } from "@clankerbox/host-contract/traits";
import { Unavailable } from "@gjermundgaraba/clankerbox-sdk";
import type { HostError, Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Context, DateTime, Effect, Layer, Option } from "effect";
import type { Scope, Duration } from "effect";

import { advancing } from "./chart.ts";
import { copyChart } from "./copy-chart.ts";
import type { CopyEvent, CopyRow } from "./copy-chart.ts";
import { driver, recording, untilRest } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { answering, Hosts } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";
import { collect, cutShort, poll, unreported } from "./operations.ts";
import { copyStep } from "./steps.ts";
import { notFound, Store } from "./store.ts";
import type { OperationOn } from "./store.ts";

export interface Interface {
  readonly publish: (
    machine: MachineRow,
    build: string
  ) => Effect.Effect<void, HostError>;
  readonly discard: (name: string) => Effect.Effect<void, Internal>;
}

export class Copies extends Context.Service<Copies, Interface>()(
  "@clankerbox/server/Copies"
) {}

const reportedBy = (
  op: OperationOn<"copy">,
  { status, outcome, error }: Report,
  at: DateTime.Utc
): CopyEvent => {
  const made = outcome.handle === undefined ? {} : { handle: outcome.handle };

  return status === "failed" || status === "cancelled"
    ? {
        type: "reported",
        status,
        error: error ?? cutShort(op),
        at,
        cleared: outcome.cleared === true,
        ...made,
      }
    : {
        type: "reported",
        status: "done",
        at,
        ...made,
      };
};

export const make = (settings: {
  readonly recheck: Duration.Duration;
}): Effect.Effect<Interface, Internal, Store | Hosts | Scope.Scope> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const hosts = yield* Hosts;

    const applying = advancing(
      store,
      copyChart,
      (_found, gone, event): CopyEvent =>
        event.type === "read"
          ? {
              type: "refused",
              error: notFound(gone.resource, gone.name),
              at: event.at,
            }
          : event
    );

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
            ? reportedBy(op, heard.report, yield* DateTime.now)
            : { type: "lost", error: unreported(op, heard.why) }
        );
        yield* collect(hosts, op);
      });

    const { drive } = yield* driver(settings.recheck, {
      chart: copyChart,
      find: store.findCopy,
      store,
      looking: (record) =>
        Effect.gen(function* () {
          const { boot } = yield* hosts.read(record.host);

          return yield* applying(record.name, {
            type: "read",
            boot,
            id: newId(),
            at: yield* DateTime.now,
          });
        }),
      polling: (record, op) =>
        poll(hosts, op, {
          cut: false,
          step: copyStep(store, record, op),
        }),
      following,
    });

    const rests = (name: string) =>
      Effect.gen(function* () {
        const found = yield* store.findCopy(name);

        if (Option.isNone(found)) {
          return true;
        }

        const { error, host, state } = found.value;

        if (error !== undefined) {
          return yield* error;
        }

        if (copyChart.activityOf(state) === "none") {
          return true;
        }

        yield* answering(hosts, host).pipe(
          Effect.mapError(
            ({ message }) => new Unavailable({ message, readOnly: true })
          )
        );

        return false;
      });

    const rested = (name: string) =>
      untilRest(store, "copy", name, settings.recheck, rests(name));

    for (const record of yield* store.copies) {
      yield* drive(record.name);
    }

    const remove = recording("copy", applying, drive);

    return {
      publish: Effect.fn("Copies.publish")(function* (
        machine: MachineRow,
        build: string
      ) {
        const name = `built-${newId().slice(0, 16)}`;
        yield* store.insertCopy({
          name,
          instance: newId(),
          createdAt: yield* DateTime.now,
          machine: machine.name,
          builderInstance: machine.instance,
          host: machine.host,
          handle: undefined,
          base: machine.base,
          cpu: machine.cpu,
          ramMib: machine.ramMib,
          diskGib: machine.diskGib,
          state: "publishing.due",
          error: undefined,
          failedAt: undefined,
          build,
        });
        yield* drive(name);
        yield* rested(name);
      }),
      discard: Effect.fn("Copies.discard")((name) =>
        remove(name, { type: "delete" }).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
          Effect.asVoid
        )
      ),
    } satisfies Interface;
  });

export const layer = (settings: {
  readonly recheck: Duration.Duration;
}): Layer.Layer<Copies, Internal, Store | Hosts> =>
  Layer.effect(Copies, make(settings));
