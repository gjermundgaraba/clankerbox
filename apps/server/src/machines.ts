import type {
  MachineRef,
  MachineState,
  Report,
} from "@clankerbox/host-contract";
import { newId } from "@clankerbox/host-contract/traits";
import {
  Internal,
  Conflict,
  GuestUnavailable,
  TransferFailed,
  ScriptFailed,
  Unsizable,
  Capacity,
  execWait,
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
  CreateRequest,
  Declared,
  Executed,
  ExecRequest,
  ListFilter,
  Machine,
  MachineOperation,
  actionsByName,
  SnapshotSource,
  SnapshotOperation,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
import { hostSessionWait } from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import {
  Cause,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Result,
} from "effect";
import type { Duration, Scope } from "effect";
import type { Socket } from "effect/socket";

import {
  effectiveBuild,
  originalRequest,
  previous,
  isBuild,
} from "./builds.ts";
import type { BuildRequest } from "./builds.ts";
import { advancing, applied } from "./chart.ts";
import type { CopyRow } from "./copy-chart.ts";
import { copyChart } from "./copy-chart.ts";
import { driver, hold, recording } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { capacity, recheckHosts, sweep } from "./fleet.ts";
import type { CapacityRead, Swept } from "./fleet.ts";
import type { HostApi } from "./hosts.ts";
import { answering, Hosts } from "./hosts.ts";
import {
  desiredOf,
  machineChart,
  toldNewReach,
  wants,
} from "./machine-chart.ts";
import type { MachineEvent, MachineRow, Fallback } from "./machine-chart.ts";
import { machineOf, readStates, stateIn, stateOf } from "./machine-view.ts";
import { collect, cutShort, poll, unreported } from "./operations.ts";
import { placing } from "./placement.ts";
import { machineStep, refOf, others, copyRefOf } from "./steps.ts";
import type { Build } from "./steps.ts";
import { notFound, readUntil, Store } from "./store.ts";
import type {
  Interface as StoreInterface,
  OperationOn,
  Submission,
} from "./store.ts";

export interface Settings {
  readonly recheck: Duration.Duration;
  readonly failedRowsLast: Duration.Duration;
  readonly authorizedKeys: string;
  readonly hookTimeoutSeconds: number;
}

type Request<N extends keyof typeof actionsByName> =
  (typeof actionsByName)[N]["input"]["Type"];

type Change<
  N extends "startMachine" | "stopMachine" | "resizeMachine" | "deleteMachine",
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
  readonly stop: Change<"stopMachine">;
  readonly resize: Change<"resizeMachine">;
  readonly delete: Change<"deleteMachine">;
  readonly exec: (
    request: ExecRequest
  ) => Effect.Effect<Executed, Answered<"execMachine">>;
  readonly session: (
    id: string
  ) => Effect.Effect<Socket.Socket, Answered<"execMachine">, Scope.Scope>;
  readonly capacity: Effect.Effect<CapacityRead, Internal>;
}

export class Machines extends Context.Service<Machines, Interface>()(
  "@clankerbox/server/Machines"
) {}

export const stoppedUnasked = (machine: string) =>
  new WrongState({
    message: `${machine} was stopped by its runtime, not by a request. Its memory and processes are gone, and nothing will start it again: start it to boot it cold`,
    machine,
    state: "stopped",
  });

const movesOn = (error: MachineRow["error"]): boolean =>
  error?._tag === "Capacity";

interface CreateHeldInMemory {
  readonly build: Build | undefined;
  readonly untried: readonly string[];
}

const absent = ({ name, state, error }: MachineRow): NotFound => {
  switch (machineChart.stageOf(state)) {
    case "undoing": {
      return new NotFound({
        message: `machine ${name}'s create failed, and is being undone: ${error?.message ?? "it ended"}`,
        id: name,
      });
    }

    case "undone": {
      return new NotFound({
        message: `machine ${name}'s create failed, so there is no machine ${name}: ${error?.message ?? "it ended"}; delete it, or create it again`,
        id: name,
      });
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
        message: `machine ${found.name} isn't made yet: its create or setup still runs`,
        machine: found.name,
      })
    : absent(found);

const madeMachine = (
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

  if (error?._tag === "Capacity") {
    return new Capacity({
      message:
        "the builder host has no room; free resources and start a new build with a fresh request ID",
      terminal: true,
    });
  }

  if (error?._tag === "ScriptFailed") {
    return error.script === "setup"
      ? new ScriptFailed({
          script: "setup",
          message: "snapshot setup failed; check the script and timeout",
        })
      : new ScriptFailed({
          script: "preparation",
          message: "builder preparation failed; check the source image",
        });
  }

  if (step !== undefined) {
    return new Internal({
      message:
        step === "setup"
          ? "setup could not be confirmed; it will not be replayed. Check its effects before rebuilding"
          : "builder preparation could not be confirmed; check guest access on the host",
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
  { status, outcome, error }: Report,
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
    status: "done",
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
    const scope = yield* Effect.scope;

    const creates = new Map<string, CreateHeldInMemory>();
    const readings = new Map<string, Swept & { readonly sweepId: number }>();

    const row = (name: string) =>
      Effect.flatMap(store.findMachine(name), (found) =>
        Effect.fromOption(found, () => notFound("machine", name))
      );

    const visible = (id: string) =>
      Effect.flatMap(row(id), (found) =>
        found.owner === undefined
          ? Effect.void
          : Effect.fail(notFound("machine", id))
      );

    const applying = advancing(store, machineChart);

    const candidates = hosts.members.map(({ id }) => id);

    const checkHost = Effect.fnUntraced(function* (
      host: string,
      name: string,
      held: CopyRow,
      machine: MachineRef,
      builder: boolean
    ) {
      const info = yield* answering(hosts, host, machine);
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
        const { machines, taken } = yield* others(store, {
          host,
          name: machine.name,
        });

        yield* hosts
          .call(host, (api) =>
            api.checkClone({ copy, machines, taken, machine })
          )
          .pipe(
            Effect.catchTag(
              ["Incompatible", "Unanswered", "Unsent"],
              ({ message }) => new Action.Unavailable({ message })
            ),
            Effect.catchTag(
              "Missing",
              (): Effect.Effect<
                never,
                TransferFailed | Internal | NotBuilt
              > => {
                if (copy.storage !== undefined) {
                  return Effect.fail(
                    new TransferFailed({
                      reason: "access",
                      message: "The host cannot access the snapshot",
                    })
                  );
                }

                const error = new NotBuilt({
                  snapshot: name,
                  message: `snapshot ${name} is missing from its host; rebuild it`,
                });

                return Effect.andThen(
                  advancing(store, copyChart)(copy.name, {
                    type: "missing",
                    host,
                    error,
                  }),
                  Effect.fail(error)
                );
              }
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
      remaining: readonly string[]
    ) {
      if (
        machine.memoryMiB < held.memoryMiB ||
        machine.diskGiB < held.diskGiB
      ) {
        return yield* new Unsizable({
          message: `snapshot ${name} needs at least ${held.memoryMiB} MiB of RAM and ${held.diskGiB} GiB of disk`,
        });
      }

      if (held.handle?._tag !== "verified") {
        return {
          info: yield* checkHost(held.host, name, held, machine, builder),
          untried: [],
        };
      }

      const errors: Array<Effect.Error<ReturnType<typeof checkHost>>> = [];

      for (const [index, id] of remaining.entries()) {
        const check = yield* Effect.result(
          checkHost(id, name, held, machine, builder)
        );

        if (Result.isSuccess(check)) {
          return { info: check.success, untried: remaining.slice(index + 1) };
        }

        errors.push(check.failure);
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
      const untried = creates.get(found.name)?.untried ?? [];
      const [first] = untried;

      if (
        !movesOn(found.error) ||
        found.state !== "undoing.sent" ||
        first === undefined
      ) {
        return;
      }

      const { source, name, cpu, memoryMiB, diskGiB } = found;
      const instance = newId();

      if (source.type === "base") {
        const info = hosts.known(first);

        return info === undefined
          ? undefined
          : { host: info.id, instance, runtime: info.traits.runtime };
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

      const { info } = next.success;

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
              !canPlace(record.owner)
            ) {
              const { fallback: _fallback, ...ended } = event;

              return applied(machineChart, record, ended, op);
            }

            return applied(machineChart, record, event, op);
          }
        );

        if (answer.at !== "written") {
          return false;
        }

        const { next } = answer;
        const held = creates.get(name);

        if (next === "removed") {
          creates.delete(name);
        } else if (next.state === "making.due" && held !== undefined) {
          creates.set(name, {
            ...held,
            untried: held.untried.slice(held.untried.indexOf(next.host) + 1),
          });
        } else if (
          next.state === "undoing.held" ||
          next.state === "undone" ||
          machineChart.stageOf(next.state) === "made"
        ) {
          creates.delete(name);
        }

        return true;
      });

    const recoveredResize = Effect.fnUntraced(function* (
      found: MachineRow,
      to: Sizes,
      error: Internal
    ) {
      const sizes = Option.getOrUndefined(
        yield* Effect.option(
          hosts.call(found.host, (api) =>
            api.readSizes({ machine: refOf(found) })
          )
        )
      );

      if (
        found.desired === "stopped" &&
        sizes !== undefined &&
        sizes.cpu === to.cpu &&
        sizes.diskGiB === to.diskGiB &&
        sizes.memoryMiB === to.memoryMiB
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
            const { handle, endpoint } = heard.report.outcome;

            const reach = {
              ...(handle === undefined ? {} : { handle }),
              ...(endpoint === undefined ? {} : { endpoint }),
            };

            if (toldNewReach(found, reach)) {
              yield* applying(name, { type: "ran", ...reach });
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
                          ? "builder creation or setup could not be confirmed after interruption; setup will not be replayed. Check its effects before rebuilding"
                          : `builder ${
                              op.kind
                            } could not be confirmed; check the host`,
                    }),
            });

            return yield* collect(hosts, op);
          }
        }
      });

    const sweptSince = (found: MachineRow, sweepAtRest: number | undefined) => {
      if (sweepAtRest === undefined) {
        return undefined;
      }

      const swept = readings.get(found.name);

      return swept !== undefined &&
        swept.sweepId > sweepAtRest &&
        swept.host === found.host
        ? swept
        : undefined;
    };

    const looking = (found: MachineRow, sweepAtRest: number | undefined) =>
      Effect.gen(function* () {
        const { name } = found;
        const swept = sweptSince(found, sweepAtRest);
        const info = swept?.info ?? (yield* hosts.read(found.host));

        const seen: MachineState =
          machineChart.stageOf(found.state) === "made"
            ? (swept?.seen ?? (yield* stateOf(hosts, found)))
            : "unknown";

        return yield* applying(name, {
          type: "read",
          seen,
          boot: info.boot,
          id: newId(),
          at: yield* DateTime.now,
          stoppedUnasked:
            found.owner === undefined
              ? stoppedUnasked(name)
              : new Internal({
                  message:
                    "the builder stopped unexpectedly before saving; build again",
                }),
        });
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
            step: machineStep(
              store,
              found,
              op,
              creates.get(found.name)?.build,
              settings.authorizedKeys,
              settings.hookTimeoutSeconds
            ),
          }),
        following,
      },
      true
    );

    const requested = recording("machine", applying, drive);

    const resolve = Effect.fnUntraced(function* (
      origin: SnapshotSource,
      sizes: Sizes
    ) {
      const { name } = origin;

      if (origin.type === "base") {
        const { source, info, untried } = yield* Effect.fromResult(
          placing(yield* hosts.checkSizes(sizes), name, origin.platform)
        );

        return {
          source,
          platform: origin.platform,
          place: () => Effect.succeed({ info, untried }),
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
          placeCopy(name, held, machine, builder, candidates),
      };
    });

    const plan = Effect.fnUntraced(function* (
      resolved: Effect.Success<ReturnType<typeof resolve>>,
      sizes: Sizes,
      owner?: string,
      labels?: CreateRequest["labels"]
    ) {
      const { source } = resolved;
      const name = `${owner === undefined ? "machine" : "builder"}-${newId()}`;

      const instance = newId();

      const { info, untried } = yield* resolved.place(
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
        host: info.id,
        handle: undefined,
        endpoint: undefined,
        desired: "running",
        state: "making.due",
        prepared: false,
        error: undefined,
        resize: undefined,
        reservedMiB: undefined,
        hostKey: undefined,
        undoneAt: undefined,
        boots: 0,
        booting: false,
        unasked: undefined,
      };

      const first = {
        id: newId(),
        boot: info.boot,
        seen: "unknown",
        at: created.createdAt,
        stoppedUnasked: stoppedUnasked(name),
      } as const;

      return { created, first, untried };
    });

    const dispatch = (name: string, held: CreateHeldInMemory) => {
      creates.set(name, held);

      return drive(name);
    };

    const submit = (
      requestId: string,
      original: string,
      submission: Submission,
      untried: readonly string[] = []
    ) => {
      const id = newId();

      return store.submit({ id, requestId, original }, submission).pipe(
        Effect.tap((accepted) => {
          if (accepted.id !== id) {
            return Effect.void;
          }

          return untried.length === 0
            ? drive(accepted.machine.id)
            : dispatch(accepted.machine.id, { untried, build: undefined });
        }),
        Effect.uninterruptible
      );
    };

    const create = Effect.fn("Machines.create")(function* ({
      requestId,
      snapshot,
      labels,
      ...sizes
    }: Request<"createMachine">) {
      const original = store.fingerprint(
        JSON.stringify([
          "create",
          snapshot,
          sizes.cpu,
          sizes.memoryMiB,
          sizes.diskGiB,
          labels === undefined
            ? null
            : Object.keys(labels)
                .toSorted()
                .map((key) => [key, labels[key]]),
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
          (resolved) => plan(resolved, sizes, undefined, labels)
        )
      );

      if (Result.isFailure(placement)) {
        return (yield* lookup) ?? (yield* placement.failure);
      }

      const { created, first, untried } = placement.success;

      return yield* submit(
        requestId,
        original,
        {
          command: "create",
          row: created,
          read: first,
        },
        untried
      );
    });

    const makeBuilder = Effect.fn("Machines.makeBuilder")(function* (
      request: BuildRequest
    ) {
      const { requestId, name: target, source, setup, ...sizes } = request;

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
          setup,
          settings.authorizedKeys,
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
      const placement = yield* Effect.result(plan(resolved, sizes, owner));

      if (Result.isFailure(placement)) {
        return (yield* join) ?? (yield* placement.failure);
      }

      const { created, first, untried } = placement.success;

      return yield* store
        .acceptBuild(identity, { ...created, owner }, first)
        .pipe(
          Effect.tap(({ id }) =>
            id === owner
              ? dispatch(created.name, {
                  untried,
                  build: setup === undefined ? {} : { setup },
                })
              : Effect.void
          ),
          Effect.uninterruptible
        );
    });

    const stepless = (name: string) => {
      const read = madeMachine(store, name);

      return readUntil(
        store,
        "machine",
        name,
        read,
        (found) => machineChart.activityOf(found.state) !== "follow"
      ).pipe(
        Effect.timeoutOrElse({
          duration: readTimeout,
          orElse: () => read,
        })
      );
    };

    type AttemptError = Effect.Error<
      ReturnType<HostApi["execMachine" | "session"]>
    >;

    const onMachine = <A, R>(
      id: string,
      run: (
        api: HostApi,
        machine: MachineRef
      ) => Effect.Effect<A, AttemptError, R>,
      within: Duration.Duration
    ) =>
      Effect.gen(function* () {
        const found = yield* stepless(id);
        const ref = refOf(found);

        return yield* hosts
          .call(found.host, (api) => run(api, ref), within)
          .pipe(
            Effect.catchTags({
              Unsent: ({ message }) => new Action.Unavailable({ message }),
              Unanswered: ({ message }) => new Unconfirmed({ message }),
              Incompatible: ({ message }) => new Unconfirmed({ message }),
            })
          );
      });

    const exec = ({ id, ...command }: ExecRequest) =>
      onMachine(
        id,
        (api, machine) => api.execMachine({ machine, ...command }),
        execWait(command.timeoutSeconds)
      );

    const session = (id: string) =>
      onMachine(
        id,
        (api, machine) => api.session({ machine }),
        hostSessionWait
      );

    const change = (
      command: "start" | "stop" | "resize" | "delete",
      { id: name, requestId }: Request<"startMachine">,
      event: Extract<MachineEvent, { type: "ask" | "delete" | "resize" }>
    ) =>
      submit(
        requestId,
        store.fingerprint(
          JSON.stringify([
            command,
            name,
            event.type === "resize"
              ? [event.sizes.cpu, event.sizes.memoryMiB, event.sizes.diskGiB]
              : null,
          ])
        ),
        { command, name, event }
      );

    const read = (id: string) =>
      Effect.flatMap(row(id), (found) =>
        Effect.map(stateOf(hosts, found), (state) => machineOf(found, state))
      );

    const tick = recheckHosts(store, hosts, settings.failedRowsLast);

    const sweeping = Effect.gen(function* () {
      const sweepId = yield* beginSweep;

      const resting = (yield* store.machines).filter(
        ({ state }) => machineChart.activityOf(state) === "recheck"
      );

      yield* sweep(hosts, resting, (found, swept) =>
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

    yield* tick;

    for (const found of yield* store.machines) {
      yield* drive(found.name);
    }

    yield* Effect.forkIn(
      Effect.forever(
        Effect.andThen(
          sweeping,
          Effect.andThen(Effect.sleep(settings.recheck), tick)
        )
      ),
      scope
    );

    return {
      list: Effect.fn("Machines.list")((filter) =>
        Effect.gen(function* () {
          const rows = (yield* store.machines).filter(
            ({ owner, labels }) =>
              owner === undefined && labelledWith(labels, filter.labels)
          );

          const states = yield* readStates(hosts, rows);

          return rows.map((found) => machineOf(found, stateIn(found, states)));
        })
      ),
      get: Effect.fn("Machines.get")((id, holdSeconds) =>
        Effect.andThen(
          Effect.andThen(
            visible(id),
            hold(
              store,
              "machine",
              id,
              store.findMachine(id),
              (found) => isResting(machineChart.phaseOf(found.state)),
              holdSeconds
            )
          ),
          read(id)
        )
      ),
      create,
      makeBuilder,
      start: (input) =>
        change("start", input, { type: "ask", desired: "running" }),
      stop: (input) =>
        change("stop", input, { type: "ask", desired: "stopped" }),
      resize: ({ id, requestId, ...sizes }) =>
        change("resize", { id, requestId }, { type: "resize", sizes }),
      delete: (input) => change("delete", input, { type: "delete" }),
      exec: Effect.fn("Machines.exec")(exec),
      session: Effect.fn("Machines.session")(session),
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
