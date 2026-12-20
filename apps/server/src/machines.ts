import type {
  MachineRef,
  MachineState,
  Report,
} from "@clankerbox/host-contract";
import {
  cloneRefusal,
  newId,
  sameSizes,
} from "@clankerbox/host-contract/traits";
import {
  Internal,
  Conflict,
  GuestUnavailable,
  TransferFailed,
  ScriptFailed,
  scriptFailed,
  Unsizable,
  Capacity,
  isResting,
  labelledWith,
  NotBuilt,
  NotFound,
  NotMade,
  readTimeout,
  Unconfirmed,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Answered,
  CapacityReport,
  Declared,
  ListFilter,
  Machine,
  MachineOperation,
  actionsByName,
  SnapshotSource,
  SnapshotOperation,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
import { hostSessionWait } from "@gjermundgaraba/clankerbox-sdk/session-http";
import type { session } from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schedule,
  Semaphore,
  Stream,
} from "effect";
import type { Scope } from "effect";
import type { Socket } from "effect/socket";

import {
  effectiveBuild,
  originalRequest,
  sortedPairs,
  previous,
  isBuild,
} from "./builds.ts";
import type { BuildRequest } from "./builds.ts";
import { advancing, applied } from "./chart.ts";
import type { CopyRow } from "./copy-chart.ts";
import { copyChart } from "./copy-chart.ts";
import { driver, recording } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { capacity, recheckHosts, sweep } from "./fleet.ts";
import type { Swept } from "./fleet.ts";
import type { Fresh, Member } from "./hosts.ts";
import { answering, bounded, Hosts, probeConcurrency } from "./hosts.ts";
import { desiredOf, machineChart, wants } from "./machine-chart.ts";
import type { MachineEvent, MachineRow, Fallback } from "./machine-chart.ts";
import {
  createUndone,
  observedMachine,
  restricted,
  sameRevision,
  readStates,
  stateIn,
  stateOf,
} from "./machine-view.ts";
import { collect, cutShort, poll, unreported } from "./operations.ts";
import type { TerminalReport } from "./operations.ts";
import { beforeAdmission, eligible, placeBase } from "./placement.ts";
import { machineStep, identityOf, refOf, others, copyRefOf } from "./steps.ts";
import { notFound, readUntil, Store } from "./store.ts";
import type {
  Interface as StoreInterface,
  OperationOn,
  Submission,
} from "./store.ts";
import { terminalHolds } from "./terminal-holds.ts";

export interface Settings {
  readonly recheck: Duration.Duration;
  readonly failedRowsLast: Duration.Duration;
}

type Request<N extends keyof typeof actionsByName> =
  (typeof actionsByName)[N]["input"]["Type"];

type Change<
  N extends
    | "startMachine"
    | "retryMachine"
    | "stopMachine"
    | "resizeMachine"
    | "deleteMachine",
> = (input: Request<N>) => Effect.Effect<MachineOperation, Declared<N>>;

export interface Interface {
  readonly list: (
    filter: ListFilter
  ) => Effect.Effect<readonly Machine[], Internal>;
  readonly get: (
    id: string,
    holdSeconds?: number
  ) => Effect.Effect<Machine, Declared<"getMachine">>;
  readonly create: (
    request: Request<"createMachine">
  ) => Effect.Effect<MachineOperation, Answered<"createMachine">>;
  readonly makeBuilder: (
    request: BuildRequest
  ) => Effect.Effect<SnapshotOperation, Answered<"createSnapshot">>;
  readonly stopBuilder: (
    id: string
  ) => Effect.Effect<void, NotFound | Internal>;
  readonly discardBuilder: (
    id: string
  ) => Effect.Effect<void, NotFound | Internal>;
  readonly start: Change<"startMachine">;
  readonly retry: Change<"retryMachine">;
  readonly stop: Change<"stopMachine">;
  readonly resize: Change<"resizeMachine">;
  readonly delete: Change<"deleteMachine">;
  readonly promoteTerminalHold: (
    input: Request<"promoteTerminalHold">
  ) => Effect.Effect<null, Declared<"promoteTerminalHold">>;
  readonly session: (
    id: string,
    expectedInstance?: string
  ) => Effect.Effect<Socket.Socket, typeof session.error.Type, Scope.Scope>;
  readonly capacity: Effect.Effect<CapacityReport, Internal>;
}

export class Machines extends Context.Service<Machines, Interface>()(
  "@clankerbox/server/Machines"
) {}

const unexpectedState = ({ name, owner }: MachineRow, state: MachineState) => {
  if (owner !== undefined) {
    return new Internal({
      message:
        state === "running" || state === "restricted"
          ? "the builder's guest preparation could not be confirmed; build again"
          : "the builder stopped unexpectedly before saving; build again",
    });
  }

  if (state === "restricted") {
    return restricted(name);
  }

  return new WrongState({
    message:
      state === "running"
        ? `${name} is running, but guest preparation could not be confirmed. Start it to verify the guest`
        : `${name} was stopped by its runtime, not by a request. It won't restart automatically. Start it to use the same disk, then check which processes survived`,
    machine: name,
    state,
  });
};

const observation = (
  found: MachineRow,
  boot: Fresh["boot"],
  seen: MachineState
) =>
  Effect.map(DateTime.now, (at) => ({
    type: "read" as const,
    seen,
    boot,
    id: newId(),
    at,
    unexpectedState: unexpectedState(found, seen),
  }));

const absent = (row: MachineRow): NotFound => {
  const { name, state, error } = row;

  switch (machineChart.stageOf(state)) {
    case "undoing": {
      return new NotFound({
        message: `machine ${name}'s create failed, and is being undone: ${error?.message ?? "it ended"}`,
        id: name,
      });
    }

    case "undone": {
      return createUndone(row);
    }

    case "deleting": {
      return new NotFound({
        message: `machine ${name} is being deleted`,
        id: name,
      });
    }

    case "making":
    case "made": {
      return notFound("machine", name);
    }
  }
};

const unmade = (found: MachineRow): NotMade | NotFound =>
  machineChart.stageOf(found.state) === "making"
    ? new NotMade({
        message: `machine ${found.name} isn't made yet: its create or preparation still runs`,
        machine: found.name,
      })
    : absent(found);

export const madeMachine = (
  store: StoreInterface,
  name: string
): Effect.Effect<MachineRow, NotMade | NotFound | Internal> =>
  Effect.gen(function* () {
    const found = yield* store.findMachine(name);

    if (Option.isNone(found) || found.value.owner !== undefined) {
      return yield* notFound("machine", name);
    }

    if (machineChart.stageOf(found.value.state) !== "made") {
      return yield* unmade(found.value);
    }

    return found.value;
  });

const failure = (
  found: MachineRow,
  op: OperationOn<"machine">,
  error: Report["error"],
  step?: Report["outcome"]["buildStep"]
) => {
  if (error?._tag === "Missing" && error.copy !== undefined) {
    return new NotBuilt({
      snapshot: found.source.name,
      message: `snapshot ${found.source.name} is missing from its host; rebuild it`,
    });
  }

  if (found.owner === undefined || error?._tag === "TransferFailed") {
    return error ?? cutShort(op);
  }

  if (error?._tag === "GuestUnavailable") {
    return new GuestUnavailable({ reason: error.reason });
  }

  if (error?._tag === "Capacity" && step === undefined) {
    return new Capacity({
      message:
        "the builder host has no room; free resources and start a new build with a fresh request ID",
      terminal: true,
    });
  }

  if (error?._tag === "ScriptFailed") {
    return step === "build" || step === "beforeSnapshot"
      ? scriptFailed(step, error.reason ?? { _tag: "unconfirmed" })
      : new ScriptFailed({
          script: "preparation",
          message: "builder preparation failed; check the source image",
        });
  }

  if (step !== undefined) {
    return new Internal({
      message:
        step === "preparation"
          ? "builder preparation could not be confirmed; check guest access on the host"
          : `${step} could not be confirmed; it will not be replayed. Check its effects before rebuilding`,
    });
  }

  if (error?._tag === "Unsizable") {
    return new Unsizable({
      message:
        "the builder host cannot allocate the requested sizes; check its limits",
    });
  }

  return new Internal({
    message: `builder ${op.kind} failed (${error?._tag ?? "no report"})`,
  });
};

const reportedBy = (
  found: MachineRow,
  op: OperationOn<"machine">,
  { status, outcome, error }: TerminalReport,
  at: DateTime.Utc,
  fallback: Fallback | undefined
): MachineEvent => {
  if (status === "failed" || status === "cancelled") {
    return {
      type: "reported",
      status,
      outcome,
      error: failure(found, op, error, outcome.buildStep),
    };
  }

  return {
    type: "reported",
    status,
    outcome,
    at,
    ...(fallback === undefined ? {} : { fallback }),
  };
};

export const make = (
  settings: Settings
): Effect.Effect<Interface, Internal, Store | Hosts | Scope.Scope> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const hosts = yield* Hosts;

    const readings = new Map<string, Swept & { readonly sweepId: number }>();

    const visible = (name: string) =>
      Effect.map(store.findMachine(name), (found) =>
        Option.filter(found, ({ owner }) => owner === undefined)
      );

    const row = (name: string) =>
      Effect.flatMap(visible(name), (found) =>
        Effect.fromOption(found, () => notFound("machine", name))
      );

    const applying = advancing(store, machineChart);

    const checkHost = Effect.fnUntraced(function* (
      info: Fresh,
      name: string,
      held: CopyRow,
      machine: MachineRef,
      builder: boolean
    ) {
      const host = info.id;
      const copy = copyRefOf(held);

      if (
        copy.storage !== undefined &&
        (copy.storage.scope !== info.storageScope ||
          info.traits.platform !== held.platform)
      ) {
        return yield* new TransferFailed({
          reason: "incompatible",
          message: "This host cannot read the snapshot",
        });
      }

      if (info.traits.platform !== held.platform) {
        return yield* new NotBuilt({
          snapshot: name,
          message: `snapshot ${name} requires ${held.platform}; check host ${held.host}'s configuration`,
        });
      }

      if (info.unsizable !== undefined) {
        return yield* info.unsizable;
      }

      if (!builder || copy.storage !== undefined) {
        const machines = yield* others(store, {
          host,
          name: machine.name,
        });

        yield* hosts
          .call(host, (api) => api.checkClone({ copy, machines, machine }))
          .pipe(
            Effect.catchTag(
              ["Incompatible", "Unanswered", "Unsent"],
              ({ message }) => new Action.Unavailable({ message })
            ),
            Effect.catchTag("Missing", (missing) =>
              Effect.fail(
                copy.storage === undefined
                  ? missing
                  : new TransferFailed({
                      reason: "access",
                      message: "The host cannot access the snapshot",
                    })
              )
            )
          );
      }

      return info;
    });

    const placeCopy = Effect.fnUntraced(function* (
      name: string,
      held: CopyRow,
      machine: MachineRef,
      builder: boolean,
      remaining: readonly Member[]
    ) {
      const refusal = cloneRefusal(held, machine, `snapshot ${name}`);

      if (refusal !== undefined) {
        return yield* refusal;
      }

      if (held.handle?._tag !== "verified") {
        if (!remaining.some((member) => member.id === held.host)) {
          return yield* new Action.Unavailable({
            message: `Host ${held.host} is unavailable`,
          });
        }

        const local = yield* answering(hosts, held.host, machine);

        return yield* checkHost(local, name, held, machine, builder);
      }

      const [[info], errors] = yield* hosts.checkSizes(machine, remaining).pipe(
        Stream.mapEffect(({ info: candidate, problem }) =>
          Effect.result(
            candidate === undefined
              ? Effect.fail(
                  new Action.Unavailable({ message: problem.message })
                )
              : checkHost(candidate, name, held, machine, builder)
          )
        ),
        Stream.takeUntil(Result.isSuccess),
        Stream.runCollect,
        Effect.map(Arr.separate)
      );

      if (info !== undefined) {
        return info;
      }

      return yield* (
        errors.find(
          (error) =>
            error._tag === "TransferFailed" && error.reason !== "incompatible"
        ) ??
        errors.find(
          (error) => error._tag === "Unavailable" || error._tag === "Internal"
        ) ??
        errors.find((error) => error._tag === "Capacity") ??
        errors.find((error) => error._tag === "Unsizable") ??
        new TransferFailed({
          reason: "incompatible",
          message: "No host supports this snapshot",
        })
      );
    });

    const fallbackFor = Effect.fnUntraced(function* (found: MachineRow) {
      const placement = store.placement(found.name);

      if (
        found.error?._tag !== "Capacity" ||
        found.state !== "undoing.sent" ||
        placement === undefined
      ) {
        return;
      }

      const { candidates } = placement;
      const index = candidates.findIndex(({ id }) => id === found.host);

      if (index === -1) {
        return;
      }

      const untried = candidates
        .slice(index + 1)
        .filter((member) =>
          member.eligible(found.source.type === "base" ? "base" : "copy")
        );

      if (untried.length === 0) {
        return;
      }

      const { source, name, cpu, memoryMiB, diskGiB } = found;
      const instance = newId();

      if (source.type === "base") {
        const placed = yield* Effect.option(
          placeBase(
            hosts,
            { cpu, memoryMiB, diskGiB },
            { ...source, platform: found.platform },
            untried
          )
        );

        if (Option.isNone(placed)) {
          return;
        }

        const { info } = placed.value;

        return { host: info.id, instance, runtime: info.traits.runtime };
      }

      const pinned = yield* store.findCopy(source.copy);

      if (Option.isNone(pinned) || pinned.value.handle?._tag !== "verified") {
        return;
      }

      const next = yield* Effect.result(
        placeCopy(
          source.name,
          pinned.value,
          { name, instance, cpu, memoryMiB, diskGiB },
          found.owner !== undefined,
          untried
        )
      );

      if (Result.isFailure(next)) {
        const { failure: error } = next;

        return error._tag === "TransferFailed" &&
          error.reason !== "incompatible"
          ? error
          : undefined;
      }

      const info = next.success;

      return { host: info.id, instance, runtime: info.traits.runtime };
    });

    const stored = (name: string, event: MachineEvent) =>
      Effect.gen(function* () {
        const answer = yield* store.advance(
          "machine",
          name,
          (record, op, canPlace) => {
            if (
              event.type === "reported" &&
              event.status === "done" &&
              event.fallback !== undefined &&
              (!canPlace(record.owner) ||
                ("host" in event.fallback &&
                  !eligible(
                    store.placement(name)?.candidates ?? [],
                    event.fallback.host,
                    record.source
                  )))
            ) {
              const { fallback: _fallback, ...ended } = event;

              return applied(machineChart, record, ended, op);
            }

            return applied(machineChart, record, event, op);
          }
        );

        return answer.at === "written";
      });

    const recoveredResize = Effect.fnUntraced(function* (
      found: MachineRow,
      to: Sizes,
      error: Internal
    ) {
      const sizes = Option.getOrUndefined(
        yield* Effect.option(
          hosts.call(found.host, (api) =>
            api.readSizes({ target: identityOf(found), purpose: "recovery" })
          )
        )
      );

      if (
        found.desired === "stopped" &&
        sizes !== undefined &&
        sameSizes(sizes, to)
      ) {
        return yield* stored(found.name, {
          type: "reported",
          status: "done",
          outcome: { sizes },
          at: yield* DateTime.now,
        });
      }

      return yield* stored(found.name, {
        type: "reported",
        status: "failed",
        outcome:
          sizes === undefined ? { reservedMiB: to.memoryMiB } : { sizes },
        error,
      });
    });

    const following = (
      found: MachineRow,
      op: OperationOn<"machine">,
      heard: Heard
    ) =>
      Effect.gen(function* () {
        const { name } = found;

        if (found.owner !== undefined && heard.at !== "lost") {
          const { buildStep } = heard.report.outcome;

          if (buildStep !== undefined && heard.report.status !== "done") {
            yield* store.noteBuildStep(found.owner, buildStep);
          }
        }

        switch (heard.at) {
          case "running": {
            const { handle } = heard.report.outcome;

            if (handle !== undefined && handle !== found.handle) {
              yield* applying(name, { type: "ran", handle });
            }

            return;
          }

          case "ended": {
            const { report } = heard;

            const fallback =
              op.kind === "remove" && report.status === "done"
                ? yield* fallbackFor(found)
                : undefined;

            const at = yield* DateTime.now;

            const written = yield* stored(
              name,
              reportedBy(found, op, report, at, fallback)
            );

            if (
              written &&
              op.kind === "make" &&
              found.source.type === "snapshot" &&
              report.error?._tag === "Missing" &&
              report.error.copy === found.source.copy
            ) {
              yield* advancing(store, copyChart)(found.source.copy, {
                type: "missing",
                host: found.host,
                error: failure(found, op, report.error),
              });
            }

            return yield* collect(hosts, op);
          }

          case "lost": {
            yield* Effect.logWarning(
              `machine ${name}'s ${op.kind} is gone from host ${op.host}`
            );

            if (op.kind === "resize") {
              yield* recoveredResize(found, op.to, unreported(op, heard.why));

              return yield* collect(hosts, op);
            }

            yield* stored(name, {
              type: "lost",
              error:
                found.owner === undefined
                  ? unreported(op, heard.why)
                  : new Internal({
                      message:
                        op.kind === "make"
                          ? "builder creation or script execution could not be confirmed after interruption; scripts will not be replayed. Check its effects before rebuilding"
                          : `builder ${
                              op.kind
                            } could not be confirmed; check the host`,
                    }),
            });

            return yield* collect(hosts, op);
          }
        }
      });

    const sweptSince = (found: MachineRow, sweepAtRest: number) => {
      const swept = readings.get(found.name);

      return swept !== undefined &&
        swept.sweepId > sweepAtRest &&
        sameRevision(swept, found)
        ? swept
        : undefined;
    };

    const fallback = yield* Semaphore.make(probeConcurrency);

    const sample = (found: MachineRow) =>
      Effect.gen(function* () {
        const { boot } = yield* hosts.read(found.host);

        const seen: MachineState =
          machineChart.stageOf(found.state) === "made"
            ? yield* stateOf(hosts, found)
            : "unknown";

        return { boot, seen };
      });

    const fallbackSample = Effect.fnUntraced(function* (found: MachineRow) {
      const until =
        (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(readTimeout);

      return yield* bounded(
        found.host,
        fallback.withPermit(
          Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
            now < until ? sample(found) : Effect.never
          )
        ),
        readTimeout
      );
    });

    const looking = (found: MachineRow, sweepAtRest: number | undefined) =>
      Effect.gen(function* () {
        const { boot, seen } =
          sweepAtRest === undefined
            ? yield* sample(found)
            : (sweptSince(found, sweepAtRest) ??
              (yield* fallbackSample(found)));

        return yield* applying(
          found.name,
          yield* observation(found, boot, seen),
          (current) => sameRevision(found, current)
        );
      });

    const { drive, beginSweep, rechecking } = yield* driver(
      settings.recheck,
      {
        chart: machineChart,
        find: store.findMachine,
        store,
        looking,
        polling: (found, op) =>
          poll(hosts, op, {
            cut: !wants(op.kind, desiredOf(found)),
            step: machineStep(store, found, op),
          }),
        following,
      },
      true
    );

    const requested = recording("machine", applying, drive);

    const fleet = hosts.fleet.pipe(
      Effect.mapError(({ message }) => new Action.Unavailable({ message }))
    );

    const resolve = Effect.fnUntraced(function* (
      origin: SnapshotSource,
      sizes: Sizes
    ) {
      const { name } = origin;

      if (origin.type === "base") {
        const { source, info, candidates } = yield* beforeAdmission(
          placeBase(hosts, sizes, origin, (yield* fleet).members)
        );

        return {
          source,
          platform: origin.platform,
          place: () => Effect.succeed({ info, candidates }),
        };
      }

      const held = Option.getOrUndefined(yield* store.current(name));

      if (held?.state !== "ready") {
        return yield* new NotBuilt({
          snapshot: name,
          message: `snapshot ${name} has no usable disk; build it or wait for publication`,
        });
      }

      return {
        source: { type: "snapshot", name, copy: held.name } as const,
        platform: held.platform,
        place: (machine: MachineRef, builder: boolean) =>
          beforeAdmission(
            Effect.flatMap(fleet, ({ members: candidates }) =>
              Effect.map(
                placeCopy(name, held, machine, builder, candidates),
                (info) => ({ info, candidates })
              )
            )
          ).pipe(
            Effect.catchTag("Missing", () => {
              const error = new NotBuilt({
                snapshot: name,
                message: `snapshot ${name} is missing from its host; rebuild it`,
              });

              return Effect.andThen(
                advancing(store, copyChart)(held.name, {
                  type: "missing",
                  host: held.host,
                  error,
                }),
                Effect.fail(error)
              );
            })
          ),
      };
    });

    const plan = Effect.fnUntraced(function* (
      resolved: Effect.Success<ReturnType<typeof resolve>>,
      sizes: Sizes,
      {
        owner,
        labels,
        hooks,
      }: Partial<Pick<MachineRow, "owner" | "labels" | "hooks">>
    ) {
      const { source } = resolved;
      const name = `${owner === undefined ? "machine" : "builder"}-${newId()}`;

      const instance = newId();

      const { info, candidates } = yield* resolved.place(
        { ...sizes, name, instance },
        owner !== undefined
      );

      const created: MachineRow = {
        name,
        owner,
        source,
        instance,
        createdAt: yield* DateTime.now,
        runtime: info.traits.runtime,
        platform: info.traits.platform,
        cpu: sizes.cpu,
        memoryMiB: sizes.memoryMiB,
        diskGiB: sizes.diskGiB,
        labels,
        hooks,
        host: info.id,
        handle: undefined,
        desired: "running",
        state: "making.due",
        prepared: false,
        startup: undefined,
        error: undefined,
        resize: undefined,
        reservedMiB: undefined,
        undoneAt: undefined,
        revision: 0,
        boots: 0,
        booting: false,
        unasked: undefined,
      };

      const first = {
        id: newId(),
        boot: info.boot,
        seen: "unknown",
        at: created.createdAt,
        unexpectedState: unexpectedState(created, "unknown"),
      } as const;

      return { created, first, candidates };
    });

    const probe = (found: MachineRow, to?: Sizes) =>
      Effect.all(
        {
          info: hosts.read(found.host, to),
          seen: stateOf(hosts, found),
          sizes:
            to === undefined
              ? Effect.void
              : hosts
                  .call(found.host, (api) =>
                    api.readSizes({
                      target: identityOf(found),
                      ...(found.reservedMiB === undefined
                        ? { knownDisk: found.diskGiB }
                        : {}),
                    })
                  )
                  .pipe(Effect.orElseSucceed(() => undefined)),
        },
        { concurrency: "unbounded" }
      ).pipe(
        Effect.flatMap(({ info, seen, sizes }) =>
          Effect.map(observation(found, info.boot, seen), (read) => ({
            read,
            ...(sizes === undefined ? {} : { sizes }),
            ...(info.unsizable === undefined
              ? {}
              : { unsizable: info.unsizable }),
          }))
        ),
        Effect.orElseSucceed(() => ({}))
      );

    const submit = <C extends MachineOperation["command"]>(
      requestId: string,
      original: string,
      submission: Submission<C>
    ) => {
      const id = newId();

      const to = "sizes" in submission ? submission.sizes : undefined;

      return Effect.uninterruptibleMask((restore) =>
        store
          .submit({ id, requestId, original }, submission, (found) =>
            restore(probe(found, to))
          )
          .pipe(
            Effect.tap((accepted) =>
              accepted.id === id ? drive(accepted.machine.id) : Effect.void
            )
          )
      );
    };

    const create = Effect.fn("Machines.create")(function* ({
      requestId,
      snapshot,
      labels,
      hooks,
      env,
      ...sizes
    }: Request<"createMachine">) {
      const original = store.fingerprint(
        JSON.stringify([
          "create",
          snapshot,
          sizes.cpu,
          sizes.memoryMiB,
          sizes.diskGiB,
          hooks,
          labels === undefined ? null : sortedPairs(labels),
          sortedPairs(env ?? {}),
        ])
      );

      const lookup = Effect.gen(function* () {
        const prior = previous(
          Option.getOrUndefined(yield* store.findReceipt(requestId)),
          { requestId, original },
          (op): op is MachineOperation => "command" in op
        );

        return prior instanceof Conflict ? yield* prior : prior;
      });

      const prior = yield* lookup;

      if (prior !== undefined) {
        return prior;
      }

      const placement = yield* Effect.result(
        Effect.flatMap(
          resolve({ type: "snapshot", name: snapshot }, sizes),
          (resolved) => plan(resolved, sizes, { labels, hooks })
        )
      );

      if (Result.isFailure(placement)) {
        return (yield* lookup) ?? (yield* placement.failure);
      }

      const { created, first, candidates } = placement.success;

      return yield* submit(requestId, original, {
        command: "create",
        row: created,
        read: first,
        candidates,
        ...(env === undefined ? {} : { env }),
      });
    });

    const makeBuilder = Effect.fn("Machines.makeBuilder")(function* (
      request: BuildRequest
    ) {
      const {
        requestId,
        name: target,
        source,
        cpu,
        memoryMiB,
        diskGiB,
        ...builder
      } = request;

      const sizes = { cpu, memoryMiB, diskGiB };

      const original = originalRequest(request, store.fingerprint);

      const lookup = Effect.flatMap(store.findReceipt(requestId), (found) => {
        const prior = previous(
          Option.getOrUndefined(found),
          { requestId, original },
          isBuild
        );

        return prior instanceof Conflict
          ? Effect.fail(prior)
          : Effect.succeed(prior);
      });

      const accepted = yield* lookup;

      if (accepted !== undefined) {
        return accepted;
      }

      const resolution = yield* Effect.result(resolve(source, sizes));

      if (Result.isFailure(resolution)) {
        return (yield* lookup) ?? (yield* resolution.failure);
      }

      const resolved = resolution.success;

      const identity = {
        requestId,
        target,
        original,
        effective: effectiveBuild(
          { ...sizes, source: resolved.source, platform: resolved.platform },
          builder,
          store.fingerprint
        ),
      };

      const join = store.joinBuild(identity, resolved.source);

      if (resolved.source.type === "snapshot") {
        const joined = yield* join;

        if (joined !== undefined) {
          return joined;
        }
      }

      const owner = newId();
      const placement = yield* Effect.result(plan(resolved, sizes, { owner }));

      if (Result.isFailure(placement)) {
        return (yield* join) ?? (yield* placement.failure);
      }

      const { created, first, candidates } = placement.success;

      return yield* store
        .acceptBuild(identity, { ...created, owner }, first, {
          candidates,
          builder,
        })
        .pipe(
          Effect.tap(({ id }) =>
            id === owner ? drive(created.name) : Effect.void
          ),
          Effect.uninterruptible
        );
    });

    const openSession = Effect.fn("Machines.session")(function* (
      id: string,
      expectedInstance?: string
    ) {
      const read = madeMachine(store, id);

      const found = yield* readUntil(
        store,
        read,
        ({ state }, written) =>
          state === "made.stepping.startup" ||
          machineChart.activityOf(state) !== "follow"
            ? undefined
            : written("machine", id),
        readTimeout
      );

      if (
        expectedInstance !== undefined &&
        found.instance !== expectedInstance
      ) {
        return yield* notFound("machine", id);
      }

      return yield* hosts
        .call(
          found.host,
          (api) => api.session({ machine: refOf(found) }),
          hostSessionWait
        )
        .pipe(
          Effect.catchTags({
            Unsent: ({ message }) => new Action.Unavailable({ message }),
            Unanswered: ({ message }) => new Unconfirmed({ message }),
            Incompatible: ({ message }) => new Unconfirmed({ message }),
          })
        );
    });

    const change = <C extends Exclude<MachineOperation["command"], "create">>(
      input: Submission<C>,
      requestId: string
    ): Effect.Effect<MachineOperation, Declared<`${C}Machine`>> => {
      const { command, name, env, holdId, force } = input;
      const sizes = "sizes" in input ? input.sizes : undefined;

      return submit(
        requestId,
        store.fingerprint(
          JSON.stringify([
            command,
            name,
            sizes === undefined
              ? null
              : [sizes.cpu, sizes.memoryMiB, sizes.diskGiB],
            sortedPairs(env ?? {}),
            holdId,
            force ?? false,
            ...("idleOnly" in input && input.idleOnly ? ["idleOnly"] : []),
          ])
        ),
        input
      );
    };

    const terminals = yield* terminalHolds(store, hosts);
    const tick = recheckHosts(store, hosts, settings.failedRowsLast);

    const sweeping = (prepare: typeof tick) =>
      Effect.gen(function* () {
        const pass = yield* prepare;
        yield* terminals.reconcile;
        const sweepId = yield* beginSweep;

        yield* sweep(hosts, pass, sweepId, (found, swept) =>
          Effect.andThen(
            Effect.sync(() => readings.set(found.name, { ...swept, sweepId })),
            rechecking(found.name, sweepId)
          )
        );

        for (const [name, swept] of readings) {
          if (swept.sweepId < sweepId) {
            readings.delete(name);
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`the sweep failed:\n${Cause.pretty(cause)}`)
        )
      );

    const idle = Effect.gen(function* () {
      for (const { name, id } of yield* store.stopIdle(newId)) {
        yield* Effect.logInfo(`stopping idle machine ${name}: operation ${id}`);
        yield* drive(name);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError(`idle stop failed:\n${Cause.pretty(cause)}`)
      )
    );

    yield* Effect.forkScoped(
      Effect.repeat(idle, Schedule.spaced(settings.recheck))
    );

    const first = yield* tick;

    for (const found of first.rows) {
      yield* drive(found.name);
    }

    yield* Effect.forkScoped(
      Effect.andThen(
        sweeping(Effect.succeed(first)),
        Effect.forever(
          Effect.andThen(Effect.sleep(settings.recheck), sweeping(tick))
        )
      )
    );

    return {
      list: Effect.fn("Machines.list")((filter) =>
        Effect.gen(function* () {
          const rows = (yield* store.machines).filter(
            ({ owner, labels }) =>
              owner === undefined && labelledWith(labels, filter.labels)
          );

          if (rows.length === 0) {
            return [];
          }

          const states = yield* readStates(hosts, rows);

          const refreshed = yield* store.machinesNamed(
            rows.map(({ name }) => name)
          );

          const current = new Map(
            refreshed.map((latest) => [latest.name, latest])
          );

          return rows.flatMap((found) => {
            const latest = current.get(found.name);

            return latest === undefined
              ? []
              : [observedMachine(found, stateIn(found, states), latest)];
          });
        })
      ),
      get: Effect.fn("Machines.get")(function* (id, holdSeconds) {
        const read = row(id);

        const found = yield* holdSeconds === undefined
          ? read
          : readUntil(
              store,
              read,
              (current, written) =>
                isResting(machineChart.phaseOf(current.state))
                  ? undefined
                  : written("machine", id),
              Duration.seconds(holdSeconds)
            );

        const seen = yield* stateOf(hosts, found);

        return observedMachine(found, seen, yield* row(id));
      }),
      create,
      makeBuilder,
      start: ({ id: name, requestId, ...input }) =>
        change({ ...input, command: "start", name }, requestId),
      retry: ({ id: name, requestId, ...input }) =>
        change({ ...input, command: "retry", name }, requestId),
      stop: ({ id: name, requestId, ...input }) =>
        change({ ...input, command: "stop", name }, requestId),
      resize: ({ id: name, requestId, cpu, memoryMiB, diskGiB, ...input }) =>
        change(
          {
            ...input,
            command: "resize",
            name,
            sizes: { cpu, memoryMiB, diskGiB },
          },
          requestId
        ),
      delete: ({ id: name, requestId, ...input }) =>
        change({ ...input, command: "delete", name }, requestId),
      promoteTerminalHold: terminals.promote,
      session: openSession,
      capacity: capacity(store, hosts).pipe(
        Effect.withSpan("Machines.capacity")
      ),
      stopBuilder: (id) => requested(id, { type: "ask", desired: "stopped" }),
      discardBuilder: (id) => requested(id, { type: "delete" }),
    } satisfies Interface;
  });

export const layer = (
  settings: Settings
): Layer.Layer<Machines, Internal, Store | Hosts> =>
  Layer.effect(Machines, make(settings));
