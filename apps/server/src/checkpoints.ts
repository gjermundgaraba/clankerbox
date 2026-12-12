import type { Report } from "@clankerbox/host-contract";
import { newId, runningCopyRefusal } from "@clankerbox/host-contract/traits";
import {
  buildCopyName,
  checkpointRests,
  isResting,
  labelledWith,
  Unavailable,
  withClass,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Answered,
  CaptureRequest,
  Checkpoint,
  Declared,
  HostError,
  ListFilter,
  Machine,
  StopRequest,
  Internal,
} from "@gjermundgaraba/clankerbox-sdk";
import { Cause, Context, DateTime, Effect, Layer, Option } from "effect";
import type { Scope, Duration } from "effect";

import { advancing, applied } from "./chart.ts";
import { checkpointChart, fromBuild } from "./checkpoint-chart.ts";
import type { CheckpointEvent, CheckpointRow } from "./checkpoint-chart.ts";
import { apart, driver, hold, recording, untilRest } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { answering, Hosts } from "./hosts.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { stateOf } from "./machine-view.ts";
import { madeMachine, Machines } from "./machines.ts";
import { collect, cutShort, poll, unreported } from "./operations.ts";
import { checkpointStep } from "./steps.ts";
import { notFound, readUntil, Store } from "./store.ts";
import type { OperationOn } from "./store.ts";

export interface Interface {
  readonly list: (
    filter: ListFilter
  ) => Effect.Effect<readonly Checkpoint[], Internal>;
  readonly get: (
    id: string,
    holdSeconds?: number
  ) => Effect.Effect<Checkpoint, Declared<"getCheckpoint">>;
  readonly capture: (
    request: CaptureRequest
  ) => Effect.Effect<Checkpoint, Declared<"captureCheckpoint">>;
  readonly stop: (
    request: StopRequest
  ) => Effect.Effect<Machine, Answered<"stopMachine">>;
  readonly delete: (
    id: string
  ) => Effect.Effect<Checkpoint | null, Declared<"deleteCheckpoint">>;
  readonly copy: (
    machine: string,
    build: string
  ) => Effect.Effect<void, HostError>;
  readonly discard: (name: string) => Effect.Effect<void, Internal>;
}

export class Checkpoints extends Context.Service<Checkpoints, Interface>()(
  "@clankerbox/server/Checkpoints"
) {}

const shown = (record: CheckpointRow): Checkpoint => ({
  id: record.name,
  createdAt: record.createdAt,
  machine: record.machine,
  base: record.base,
  ...withClass(record),
  phase: checkpointChart.phaseOf(record.state),
  ...(record.labels === undefined ? {} : { labels: record.labels }),
  ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
  ...(record.error === undefined ? {} : { error: record.error }),
});

const awaits = (machine: Option.Option<MachineRow>): boolean =>
  Option.exists(
    machine,
    (found) => !isResting(machineChart.phaseOf(found.state))
  );

const expired = (record: CheckpointRow, now: DateTime.Utc): boolean =>
  record.state === "ready" &&
  record.expiresAt !== undefined &&
  DateTime.toEpochMillis(record.expiresAt) < DateTime.toEpochMillis(now);

const reportedBy = (
  op: OperationOn<"checkpoint">,
  { status, outcome, error }: Report,
  at: DateTime.Utc
): CheckpointEvent => {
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
        ...(outcome.pin === undefined ? {} : { pin: outcome.pin }),
      };
};

export const make = (settings: {
  readonly recheck: Duration.Duration;
}): Effect.Effect<
  Interface,
  Internal,
  Store | Hosts | Machines | Scope.Scope
> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const hosts = yield* Hosts;
    const machines = yield* Machines;
    const scope = yield* Effect.scope;

    const row = (name: string) =>
      Effect.flatMap(store.findCheckpoint(name), (found) =>
        Effect.fromOption(
          Option.filter(found, (record) => !fromBuild(record)),
          () => notFound("checkpoint", name)
        )
      );

    const applying = advancing(store, checkpointChart);

    const lostWhy = (
      record: CheckpointRow,
      op: OperationOn<"checkpoint">,
      why: string
    ) =>
      Effect.map(store.findMachine(record.machine), (source) =>
        op.kind === "capture" && Option.isNone(source)
          ? notFound("machine", record.machine)
          : unreported(op, why)
      );

    const following = (
      record: CheckpointRow,
      op: OperationOn<"checkpoint">,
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
            : { type: "lost", error: yield* lostWhy(record, op, heard.why) }
        );
        yield* collect(hosts, op);
      });

    const { drive } = yield* driver(settings.recheck, {
      chart: checkpointChart,
      find: store.findCheckpoint,
      store,
      looking: (record) =>
        Effect.gen(function* () {
          const { boot } = yield* hosts.read(record.host);

          return yield* applying(record.name, {
            type: "read",
            boot,
            id: newId(),
            awaiting:
              record.state === "capturing.due" &&
              awaits(yield* store.findMachine(record.machine)),
          });
        }),
      polling: (record, op) =>
        poll(hosts, op, {
          cut: false,
          step: checkpointStep(store, record, op),
        }),
      following,
    });

    const remove = (name: string) =>
      Effect.map(
        recording("checkpoint", applying, drive)(name, { type: "delete" }),
        ({ next }) => (next === "removed" ? null : shown(next))
      );

    const driveOnRest = (name: string, machine: string) =>
      readUntil(
        store,
        "machine",
        machine,
        store.findMachine(machine),
        (found) => !awaits(found)
      ).pipe(
        Effect.andThen(drive(name)),
        Effect.catch(({ message }) =>
          Effect.logError(
            `checkpoint ${name} couldn't wait for machine ${machine} to rest, so the next recheck drives it: ${message}`
          )
        ),
        apart({ checkpoint: name }),
        Effect.forkIn(scope),
        Effect.asVoid
      );

    const recorded = (
      { machine: source, name, labels, expiresAt }: CaptureRequest,
      build?: string
    ) =>
      Effect.gen(function* () {
        const machine = yield* madeMachine(store, source);

        const record: CheckpointRow = {
          name,
          instance: newId(),
          createdAt: yield* DateTime.now,
          machine: source,
          host: machine.host,
          runtime: machine.runtime,
          pin: undefined,
          handle: undefined,
          base: machine.base,
          cpu: machine.cpu,
          ramMib: machine.ramMib,
          diskGib: machine.diskGib,
          labels,
          state: "capturing.due",
          error: undefined,
          failedAt: undefined,
          expiresAt,
          build,
          tailnet: machine.tailnet,
        };

        yield* store.insertCheckpoint(record);

        return record;
      });

    const driven = (record: CheckpointRow) =>
      Effect.andThen(
        drive(record.name),
        driveOnRest(record.name, record.machine)
      );

    const capturing = (request: CaptureRequest, build?: string) =>
      Effect.gen(function* () {
        const record = yield* recorded(request, build);

        yield* driven(record);

        return shown(record);
      });

    const discarded = ({ name, instance }: CheckpointRow) =>
      store
        .advance("checkpoint", name, (found, op) =>
          found.instance === instance
            ? applied(checkpointChart, found, { type: "delete" }, op)
            : { next: found, finish: false }
        )
        .pipe(
          Effect.andThen(drive(name)),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `couldn't discard checkpoint ${name}, whose stop was refused, so it stays a capture of its own, which runs now or at the next start of the control plane: ${Cause.pretty(cause)}`
            )
          )
        );

    const rests = (name: string) =>
      Effect.gen(function* () {
        const found = yield* store.findCheckpoint(name);

        if (Option.isNone(found)) {
          return true;
        }

        const { error, host, state } = found.value;

        if (error !== undefined) {
          return yield* error;
        }

        if (checkpointChart.activityOf(state) === "none") {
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
      untilRest(store, "checkpoint", name, settings.recheck, rests(name));

    const asked = (request: CaptureRequest) =>
      Effect.gen(function* () {
        const present = yield* store.findMachine(request.machine);

        if (
          Option.isSome(present) &&
          machineChart.stageOf(present.value.state) === "made"
        ) {
          const found = present.value;

          const [seen, info] = yield* Effect.all(
            [stateOf(hosts, found), Effect.option(hosts.read(found.host))],
            { concurrency: "unbounded" }
          );

          const refusal = Option.isSome(info)
            ? runningCopyRefusal(found.name, seen, found.pin, info.value.pin)
            : undefined;

          if (refusal !== undefined) {
            return yield* refusal;
          }
        }

        return yield* capturing(request);
      });

    const stopping = ({ id, capture }: StopRequest) =>
      Effect.gen(function* () {
        if (capture === undefined) {
          return yield* machines.stop(id);
        }

        const found = yield* madeMachine(store, id);

        yield* answering(hosts, found.host);

        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const record = yield* recorded({ machine: id, ...capture });

            const stopped = yield* machines
              .stop(id)
              .pipe(Effect.tapError(() => discarded(record)));

            yield* driven(record);

            return stopped;
          })
        );
      });

    const sweep = Effect.gen(function* () {
      const now = yield* DateTime.now;

      for (const record of yield* store.checkpoints) {
        if (expired(record, now)) {
          yield* Effect.logInfo(`checkpoint ${record.name} expired`);
          yield* remove(record.name);
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError(`the expiry sweep failed:\n${Cause.pretty(cause)}`)
      )
    );

    for (const record of yield* store.checkpoints) {
      yield* drive(record.name);
    }

    yield* Effect.forkIn(
      Effect.forever(Effect.andThen(Effect.sleep(settings.recheck), sweep)),
      scope
    );

    return {
      list: Effect.fn("Checkpoints.list")((filter) =>
        Effect.map(store.checkpoints, (records) =>
          records.flatMap((record) =>
            !fromBuild(record) && labelledWith(record.labels, filter.labels)
              ? [shown(record)]
              : []
          )
        )
      ),
      get: Effect.fn("Checkpoints.get")((id, holdSeconds) =>
        Effect.andThen(
          hold(
            store,
            "checkpoint",
            id,
            store.findCheckpoint(id),
            (found) => checkpointRests(shown(found)),
            holdSeconds
          ),
          Effect.map(row(id), shown)
        )
      ),
      capture: Effect.fn("Checkpoints.capture")(asked),
      stop: Effect.fn("Checkpoints.stop")(stopping),
      delete: Effect.fn("Checkpoints.delete")((id) =>
        Effect.andThen(row(id), remove(id))
      ),
      copy: Effect.fn("Checkpoints.copy")((machine, build) => {
        const name = buildCopyName();

        return capturing({ machine, name }, build).pipe(
          Effect.andThen(rested(name)),
          Effect.asVoid
        );
      }),
      discard: Effect.fn("Checkpoints.discard")((name) =>
        remove(name).pipe(Effect.catchTag("NotFound", () => Effect.void))
      ),
    } satisfies Interface;
  });

export const layer = (settings: {
  readonly recheck: Duration.Duration;
}): Layer.Layer<Checkpoints, Internal, Store | Hosts | Machines> =>
  Layer.effect(Checkpoints, make(settings));
