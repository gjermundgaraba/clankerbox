import { Internal, NotFound } from "@gjermundgaraba/clankerbox-sdk";
import type {
  Answered,
  HostError,
  Snapshot,
  SnapshotOperation,
  Declared,
} from "@gjermundgaraba/clankerbox-sdk";
import { Context, Effect, Layer, Option } from "effect";
import type { Duration, Scope } from "effect";

import type { BuildRequest } from "./builds.ts";
import { Copies } from "./copies.ts";
import { copyChart } from "./copy-chart.ts";
import { hold } from "./driver.ts";
import { machineChart } from "./machine-chart.ts";
import { Machines } from "./machines.ts";
import { forPending, Store } from "./store.ts";
import type { Pending } from "./store.ts";

export interface Interface {
  readonly list: Effect.Effect<readonly Snapshot[], Internal>;
  readonly get: (
    name: string
  ) => Effect.Effect<Snapshot, Declared<"getSnapshot">>;
  readonly operation: (
    id: string,
    holdSeconds?: number
  ) => Effect.Effect<SnapshotOperation, Declared<"getSnapshotOperation">>;
  readonly lookup: (
    requestId: string
  ) => Effect.Effect<SnapshotOperation, Declared<"lookupSnapshotRequest">>;
  readonly create: (
    request: BuildRequest
  ) => Effect.Effect<SnapshotOperation, Answered<"createSnapshot">>;
  readonly delete: (
    name: string
  ) => Effect.Effect<null, Declared<"deleteSnapshot">>;
}

export class Snapshots extends Context.Service<Snapshots, Interface>()(
  "@clankerbox/server/Snapshots"
) {}

export const make = (settings: {
  readonly recheck: Duration.Duration;
}): Effect.Effect<Interface, never, Store | Machines | Copies | Scope.Scope> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const machines = yield* Machines;
    const copies = yield* Copies;

    const finish = ({ name, id }: SnapshotOperation, error?: HostError) =>
      store.advanceSnapshot(name, ({ current, writer, output }) => {
        if (writer !== id) {
          return;
        }

        if (
          error === undefined &&
          output?.state === "ready" &&
          output.handle !== undefined
        ) {
          return { current: output.name };
        }

        return {
          current,
          error:
            error ??
            output?.error ??
            new Internal({
              message: "save returned no usable disk; build again",
            }),
        };
      });

    const progress = Effect.fnUntraced(
      function* ({ operation, builder, output, retire }: Pending) {
        const { id, status } = operation;

        if (status !== "building") {
          if (output !== undefined) {
            if (output.state === "publishing.sent") {
              return;
            }

            if (
              retire &&
              (copyChart.activityOf(output.state) === "none" ||
                output.state === "publishing.due")
            ) {
              yield* copies.discard(output.name);
            }
          }

          if (
            builder !== undefined &&
            machineChart.stageOf(builder.state) !== "deleting"
          ) {
            yield* machines.discardBuilder(builder.name);
          }

          return;
        }

        if (output !== undefined) {
          if (copyChart.stageOf(output.state) !== "publishing") {
            yield* finish(operation);
          }

          return;
        }

        if (
          builder === undefined ||
          builder.state === "made.lost" ||
          machineChart.phaseOf(builder.state) === "failed" ||
          (builder.error !== undefined && builder.error._tag !== "Capacity")
        ) {
          return yield* finish(
            operation,
            builder?.error ??
              new Internal({
                message: "builder lost before saving; build again",
              })
          );
        }

        if (builder.state !== "made.settled") {
          return;
        }

        yield* builder.desired === "running"
          ? machines.stopBuilder(builder.name)
          : copies.publish(builder, id);
      },
      Effect.catchTag(["NotFound", "Conflict"], () => Effect.void)
    );

    const pass = Effect.gen(function* () {
      yield* store.changed.close;
      yield* forPending(store, progress);
    }).pipe(
      Effect.catchCause(() =>
        Effect.logError(
          "could not advance snapshot operations; retrying on recheck"
        )
      )
    );

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.andThen(
          pass,
          Effect.timeoutOption(store.changed.await, settings.recheck)
        )
      )
    );

    return {
      list: store.snapshots,
      get: Effect.fn("Snapshots.get")(function* (id) {
        return yield* Effect.fromOption(
          yield* store.findSnapshot(id),
          () => new NotFound({ message: `no snapshot ${id}`, id })
        );
      }),
      create: machines.makeBuilder,
      lookup: Effect.fn("Snapshots.lookup")(function* (requestId) {
        const receipt = yield* Effect.fromOption(
          yield* store.findReceipt(requestId),
          () =>
            new NotFound({
              id: requestId,
              message: `no receipt for request ${
                requestId
              }; it may still have run`,
            })
        );

        return receipt.operation;
      }),
      delete: (name) =>
        Effect.as(
          store.advanceSnapshot(name, () => ({
            current: null,
            error: new Internal({
              message: "snapshot deleted before publication",
            }),
          })),
          null
        ),
      operation: Effect.fn("Snapshots.operation")(function* (id, holdSeconds) {
        const read = store.findSnapshotOperation(id);
        yield* hold(
          store,
          "snapshotOperation",
          id,
          read,
          (op) => op.status !== "building",
          holdSeconds
        );
        const op = yield* read;

        if (Option.isNone(op)) {
          return yield* new NotFound({
            id,
            message: `no snapshot operation ${id}`,
          });
        }

        return op.value;
      }),
    } satisfies Interface;
  });

export const layer = (settings: { readonly recheck: Duration.Duration }) =>
  Layer.effect(Snapshots, make(settings));
