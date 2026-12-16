import type { Report } from "@clankerbox/host-contract";
import { newId } from "@clankerbox/host-contract/traits";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import type { Conflict } from "@gjermundgaraba/clankerbox-sdk";
import { Context, DateTime, Effect, Layer } from "effect";
import type { Scope, Duration } from "effect";

import { advancing } from "./chart.ts";
import { copyChart } from "./copy-chart.ts";
import type { CopyEvent, CopyRow } from "./copy-chart.ts";
import { driver, recording } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { Hosts } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";
import { Unsendable, collect, poll } from "./operations.ts";
import { copyStep } from "./steps.ts";
import { forPending, Store } from "./store.ts";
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
  op: OperationOn<"copy">,
  { status, outcome, error }: Report
): CopyEvent => {
  const made = outcome.handle === undefined ? {} : { handle: outcome.handle };

  return status === "failed" || status === "cancelled"
    ? {
        type: "reported",
        status,
        error: new Internal({
          message: `snapshot ${op.kind} failed (${error?._tag ?? status}); check the host`,
        }),
        cleared: outcome.cleared === true,
        ...made,
      }
    : {
        type: "reported",
        status: "done",
        ...made,
      };
};

export const make = (settings: {
  readonly recheck: Duration.Duration;
}): Effect.Effect<Interface, Internal, Store | Hosts | Scope.Scope> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const hosts = yield* Hosts;

    const unsent = new Set<string>();

    const applying = advancing(
      store,
      copyChart,
      (_found, _gone, event): CopyEvent =>
        event.type === "read"
          ? {
              type: "refused",
              error: new Internal({
                message: "builder unavailable before save; build again",
              }),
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

        unsent.delete(op.id);
        yield* applying(
          record.name,
          heard.at === "ended"
            ? reportedBy(op, heard.report)
            : {
                type: "lost",
                error: new Internal({
                  message: `snapshot ${op.kind} could not be confirmed`,
                }),
              }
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

          const id = newId();

          const written = yield* applying(record.name, {
            type: "read",
            boot,
            id,
          });

          if (
            written.at === "written" &&
            written.next !== "removed" &&
            written.next.state === "publishing.sent"
          ) {
            unsent.add(id);
          }

          return written;
        }),
      polling: (record, op) =>
        poll(hosts, op, {
          cut: false,
          step: Effect.suspend(() =>
            op.kind === "publish" && !unsent.delete(op.id)
              ? Effect.fail(
                  new Unsendable({
                    why: "cannot repeat a save after a lost report",
                  })
                )
              : copyStep(store, record, op)
          ),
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
          builderInstance: machine.instance,
          host: machine.host,
          handle: undefined,
          origin: machine.origin,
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
