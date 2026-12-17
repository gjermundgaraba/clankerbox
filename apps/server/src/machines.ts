import type { MachineState, Report } from "@clankerbox/host-contract";
import { newId, sizeRefusal } from "@clankerbox/host-contract/traits";
import {
  Internal,
  Conflict,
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
  ResizeRequest,
  SnapshotSource,
  SnapshotOperation,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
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

import { effectiveBuild, originalRequest, previous } from "./builds.ts";
import type { BuildRequest } from "./builds.ts";
import { advancing } from "./chart.ts";
import type { CopyRow } from "./copy-chart.ts";
import { copyChart } from "./copy-chart.ts";
import { driver, hold, recording } from "./driver.ts";
import type { Heard } from "./driver.ts";
import { capacity, recheckHosts, sweep } from "./fleet.ts";
import type { CapacityRead, Swept } from "./fleet.ts";
import { answering, Hosts } from "./hosts.ts";
import {
  desiredOf,
  machineChart,
  toldNewReach,
  wants,
} from "./machine-chart.ts";
import type { MachineEvent, MachineRow, Move, Wish } from "./machine-chart.ts";
import { machineOf, readStates, stateIn, stateOf } from "./machine-view.ts";
import { collect, cutShort, poll, unreported } from "./operations.ts";
import { placing } from "./placement.ts";
import { machineStep, refOf } from "./steps.ts";
import type { Build } from "./steps.ts";
import { notFound, readUntil, Store } from "./store.ts";
import type { Interface as StoreInterface, OperationOn } from "./store.ts";

export interface Settings {
  readonly recheck: Duration.Duration;
  readonly failedRowsLast: Duration.Duration;
  readonly authorizedKeys: string;
  readonly hookTimeoutSeconds: number;
}

export interface Interface {
  readonly list: (
    filter: ListFilter
  ) => Effect.Effect<readonly Machine[], Internal>;
  readonly get: (
    id: string,
    holdSeconds?: number
  ) => Effect.Effect<Machine, Declared<"getMachine">>;
  readonly create: (
    request: CreateRequest
  ) => Effect.Effect<Machine, Answered<"createMachine">>;
  readonly makeBuilder: (
    request: BuildRequest
  ) => Effect.Effect<SnapshotOperation, Answered<"createSnapshot">>;
  readonly stopBuilder: (
    id: string
  ) => Effect.Effect<void, NotFound | Internal>;
  readonly discardBuilder: (
    id: string
  ) => Effect.Effect<void, NotFound | Internal>;
  readonly start: (
    id: string
  ) => Effect.Effect<Machine, Declared<"startMachine">>;
  readonly stop: (
    id: string
  ) => Effect.Effect<Machine, Declared<"stopMachine">>;
  readonly resize: (
    request: ResizeRequest
  ) => Effect.Effect<Machine, Declared<"resizeMachine">>;
  readonly delete: (
    id: string
  ) => Effect.Effect<Machine | null, Declared<"deleteMachine">>;
  readonly exec: (
    request: ExecRequest
  ) => Effect.Effect<Executed, Answered<"execMachine">>;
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

  if (found.owner === undefined) {
    return error ?? cutShort(op);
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

    const movedOn = (found: MachineRow): Move | undefined => {
      const [next] = creates.get(found.name)?.untried ?? [];
      const info = next === undefined ? undefined : hosts.known(next);

      return info === undefined || !movesOn(found.error)
        ? undefined
        : {
            host: info.id,
            instance: newId(),
            runtime: info.traits.runtime,
          };
    };

    const reportedBy = (
      found: MachineRow,
      op: OperationOn<"machine">,
      { status, outcome, error }: Report,
      at: DateTime.Utc
    ): MachineEvent => {
      if (status === "failed" || status === "cancelled") {
        return {
          type: "reported",
          status,
          outcome,
          error: failure(found, op, error, outcome.buildStep),
        };
      }

      const move = op.kind === "remove" ? movedOn(found) : undefined;

      return {
        type: "reported",
        status: "done",
        outcome,
        at,
        ...(move === undefined ? {} : { move }),
      };
    };

    const stored = (name: string, event: MachineEvent) =>
      Effect.gen(function* () {
        const answer = yield* applying(name, event);

        if (answer.at !== "written") {
          return false;
        }

        const { next } = answer;
        const held = creates.get(name);

        if (next === "removed") {
          creates.delete(name);
        } else if (next.state === "making.due" && held !== undefined) {
          creates.set(name, { ...held, untried: held.untried.slice(1) });
        } else if (
          next.state === "undone" ||
          machineChart.stageOf(next.state) === "made"
        ) {
          creates.delete(name);
        }

        return true;
      });

    const sizesRead = (found: MachineRow) =>
      hosts
        .call(found.host, (api) => api.readSizes({ machine: refOf(found) }))
        .pipe(
          Effect.matchEffect({
            onFailure: ({ message }) =>
              Effect.logWarning(
                `couldn't read the sizes of ${found.name}, so it keeps those it has: ${message}`
              ),
            onSuccess: (sizes) =>
              Effect.asVoid(applying(found.name, { type: "sized", sizes })),
          })
        );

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

            const at = yield* DateTime.now;

            const written = yield* stored(
              name,
              reportedBy(found, op, report, at)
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

            const written = yield* stored(name, {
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

            if (written && op.kind === "resize") {
              yield* sizesRead(found);
            }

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

    const remove = (name: string) =>
      Effect.map(requested(name, { type: "delete" }), ({ next }) =>
        next === "removed" ? null : machineOf(next)
      );

    const recorded = (name: string, event: MachineEvent) =>
      Effect.gen(function* () {
        const { next, moved } = yield* requested(name, event);

        if (next === "removed") {
          return yield* notFound("machine", name);
        }

        return { next, moved };
      });

    const checkHost = Effect.fnUntraced(function* (
      name: string,
      held: CopyRow,
      sizes: Sizes
    ) {
      const info = yield* answering(hosts, held.host, sizes);

      if (info.traits.platform !== held.platform) {
        return yield* new NotBuilt({
          snapshot: name,
          message: `snapshot ${name} requires ${held.platform}; check host ${held.host}'s configuration`,
        });
      }

      if (info.unsizable !== undefined) {
        return yield* info.unsizable;
      }

      if (sizes.memoryMiB < held.memoryMiB || sizes.diskGiB < held.diskGiB) {
        return yield* new Unsizable({
          message: `snapshot ${name} needs at least ${held.memoryMiB} MiB of RAM and ${held.diskGiB} GiB of disk`,
        });
      }

      return info;
    });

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
          host: Effect.succeed(info),
          untried,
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
        host: checkHost(name, held, sizes),
        untried: [],
      };
    });

    const plan = Effect.fnUntraced(function* (
      { source, host, untried }: Effect.Success<ReturnType<typeof resolve>>,
      sizes: Sizes,
      owner?: string,
      labels?: CreateRequest["labels"]
    ) {
      const info = yield* host;
      const name = `${owner === undefined ? "machine" : "builder"}-${newId()}`;

      const created: MachineRow = {
        name,
        owner,
        source,
        instance: newId(),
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

    const create = Effect.fn("Machines.create")(function* ({
      snapshot,
      labels,
      ...sizes
    }: CreateRequest) {
      const resolved = yield* resolve(
        { type: "snapshot", name: snapshot },
        sizes
      );

      const { created, first, untried } = yield* plan(
        resolved,
        sizes,
        undefined,
        labels
      );

      return yield* store.insertMachine(created, first).pipe(
        Effect.tap(() => dispatch(created.name, { build: undefined, untried })),
        Effect.map((made) => machineOf(made)),
        Effect.uninterruptible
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
          requestId,
          original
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

    const asked = (name: string, desired: Wish) =>
      Effect.gen(function* () {
        const { next, moved } = yield* recorded(name, {
          type: "ask",
          desired,
        });

        return moved || machineChart.stageOf(next.state) === "deleting"
          ? machineOf(next)
          : yield* absent(next);
      });

    const stepless = (name: string) =>
      readUntil(
        store,
        "machine",
        name,
        row(name),
        (found) => machineChart.activityOf(found.state) !== "follow"
      ).pipe(
        Effect.timeoutOrElse({ duration: readTimeout, orElse: () => row(name) })
      );

    const exec = ({ id, ...command }: ExecRequest) =>
      Effect.gen(function* () {
        yield* madeMachine(store, id);

        const found = yield* stepless(id);

        if (machineChart.stageOf(found.state) !== "made") {
          return yield* unmade(found);
        }

        const ref = refOf(found);

        const { timeoutSeconds } = command;

        return yield* hosts
          .call(
            found.host,
            (api) => api.execMachine({ machine: ref, ...command }),
            execWait(timeoutSeconds)
          )
          .pipe(
            Effect.catchTags({
              Unsent: ({ message }) => new Action.Unavailable({ message }),
              Unanswered: ({ message }) => new Unconfirmed({ message }),
              Incompatible: ({ message }) => new Unconfirmed({ message }),
            })
          );
      });

    const resize = (request: ResizeRequest) =>
      Effect.gen(function* () {
        const { id, ...sizes } = request;
        const found = yield* row(id);
        const info = hosts.known(found.host);

        if (
          info !== undefined &&
          machineChart.stageOf(found.state) === "made"
        ) {
          const refusal = sizeRefusal(info.traits, id, found, sizes);

          if (refusal !== undefined) {
            return yield* refusal;
          }
        }

        const { next, moved } = yield* recorded(id, {
          type: "resize",
          sizes,
        });

        return moved || machineChart.stageOf(next.state) === "deleting"
          ? machineOf(next)
          : yield* unmade(next);
      });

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
      start: Effect.fn("Machines.start")((id) =>
        Effect.andThen(visible(id), asked(id, "running"))
      ),
      stop: Effect.fn("Machines.stop")((id) =>
        Effect.andThen(visible(id), asked(id, "stopped"))
      ),
      resize: Effect.fn("Machines.resize")((request) =>
        Effect.andThen(visible(request.id), resize(request))
      ),
      delete: Effect.fn("Machines.delete")((id) =>
        Effect.andThen(visible(id), remove(id))
      ),
      exec: Effect.fn("Machines.exec")(exec),
      capacity: capacity(store, hosts).pipe(
        Effect.withSpan("Machines.capacity")
      ),
      stopBuilder: (id) => Effect.asVoid(asked(id, "stopped")),
      discardBuilder: (id) => Effect.asVoid(remove(id)),
    } satisfies Interface;
  });

export const layer = (
  settings: Settings
): Layer.Layer<Machines, Internal, Store | Hosts> =>
  Layer.effect(Machines, make(settings));
