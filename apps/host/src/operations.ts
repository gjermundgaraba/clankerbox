import type {
  HostSession,
  Clone,
  CopyRef,
  CopyDestination,
  MachineRef,
  MachineState,
  Operation,
  Outcome,
  Ref,
  Report,
  Scope as Resource,
  Source,
  Step,
} from "@clankerbox/host-contract";
import { sizeRefusal, isId } from "@clankerbox/host-contract/traits";
import {
  Conflict,
  TransferFailed,
  Unsizable,
  ScriptFailed,
  Internal,
  NotOffered,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Capacity,
  HostError,
  Missing,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  References,
  Semaphore,
} from "effect";
import type { FileSystem, Path, Scope } from "effect";
import { Hex } from "effect/encoding";
import type { Socket } from "effect/socket";

import { connected, provisioner } from "./connection.ts";
import { leavingPhase, runInGuest } from "./exec.ts";
import type { Leaving } from "./exec.ts";
import {
  rotate,
  newIdentity,
  addMissingKeys,
  leave,
  prepareBase,
  prepare,
  runSetup,
} from "./guest.ts";
import { Reaches } from "./reach.ts";
import * as Recheck from "./recheck.ts";
import {
  lastLines,
  inTime,
  missing,
  Runtime,
  sizedBy,
  stateIn,
  targetOf,
} from "./runtime.ts";
import type {
  Booting,
  Handle,
  Held,
  Observed,
  Origin,
  Sized,
  Target,
} from "./runtime.ts";
import type { HostSettings } from "./settings.ts";

export interface Interface {
  readonly baseSources: Readonly<Record<string, string>>;
  readonly boot: string;
  readonly run: (operation: Operation) => Effect.Effect<Report, Conflict>;
  readonly wait: (id: string) => Effect.Effect<Report>;
  readonly cancel: (id: string) => Effect.Effect<void>;
  readonly collect: (id: string) => Effect.Effect<void>;
  readonly checkClone: (
    clone: Clone
  ) => Effect.Effect<
    null,
    Internal | Capacity | Missing | Unsizable | TransferFailed
  >;
  readonly read: (
    machines: readonly Ref[]
  ) => Effect.Effect<Observed, Internal>;
  readonly sizes: (
    machine: MachineRef
  ) => Effect.Effect<Sizes, Missing | Internal>;
  readonly capacity: (
    machines: readonly MachineRef[]
  ) => ReturnType<Runtime["Service"]["capacity"]>;
  readonly adopt: Recheck.Interface["adopt"];
  readonly session: (
    machine: MachineRef,
    accept: Effect.Effect<Socket.Socket, Internal>
  ) => Effect.Effect<void, typeof HostSession.error.Type>;
}

export class Operations extends Context.Service<Operations, Interface>()(
  "@clankerbox/host/Operations"
) {}

const reportWait = Duration.seconds(5);

const keyOf = ({ resource, name }: Resource) => `${resource} ${name}`;

const sizedOf = (machine: MachineRef, handle: Handle): Sized => ({
  ...targetOf(machine, handle),
  cpu: machine.cpu,
  memoryMiB: machine.memoryMiB,
  diskGiB: machine.diskGiB,
});

const surviving = <A, E>(what: string, work: Effect.Effect<A, E>) =>
  Effect.catchCauseFilter(work, Cause.findDefect, (_defect, cause) =>
    Effect.andThen(
      Effect.logError(`${what} died:\n${Cause.pretty(cause)}`),
      Effect.fail(
        new Internal({ message: `${what} died; the host log has why` })
      )
    )
  );

interface Progress {
  status: Report["status"];
  outcome: Outcome;
  transfer: Report["transfer"];
  error: HostError | undefined;
}

const tracking = (progress: Progress) => (sample: Report["transfer"]) => {
  progress.transfer = sample;
};

const incompatible = () =>
  new TransferFailed({
    reason: "incompatible",
    message: "The snapshot does not match this host's storage",
  });

interface Entry {
  readonly scope: Resource;
  readonly fiber: Fiber.Fiber<void, HostError>;
  readonly progress: Progress;
}

const oneLine = ({ message }: HostError): string => {
  const [first = "", ...rest] = message.split("\n");

  return rest.length === 0
    ? first
    : `${first} (${rest.length} more lines in the operation's report)`;
};

const ended = (
  progress: Progress,
  id: string,
  name: string,
  exit: Exit.Exit<void, HostError>
) =>
  Effect.gen(function* () {
    if (Exit.isSuccess(exit)) {
      progress.status = "done";

      return yield* Effect.logInfo(`${name} done, operation ${id}`);
    }

    if (Cause.hasInterruptsOnly(exit.cause)) {
      progress.status = "cancelled";

      return yield* Effect.logInfo(`${name} cancelled, operation ${id}`);
    }

    const error = Option.getOrElse(
      Cause.findErrorOption(exit.cause),
      () => new Internal({ message: `${name} died; the host log has why` })
    );

    progress.status = "failed";
    progress.error = error;

    yield* Cause.hasDies(exit.cause)
      ? Effect.logError(`${name} died, operation ${id}`, exit.cause)
      : Effect.logInfo(`${name} failed, operation ${id}: ${oneLine(error)}`);
  });

const privateStep = (
  step: Step,
  progress: Progress,
  work: Effect.Effect<void, HostError>
) => {
  if (
    step._tag !== "publish" &&
    (step._tag !== "make" || step.builder === undefined)
  ) {
    return work;
  }

  const failed = () =>
    new Internal({
      message:
        step._tag === "make"
          ? "The host could not prepare the builder"
          : "The host could not save the snapshot",
    });

  return work.pipe(
    Effect.catchDefect(() => Effect.fail(failed())),
    Effect.mapError((error) => {
      if (error._tag === "GuestUnavailable") {
        return error;
      }

      const script = progress.outcome.buildStep;

      if (script !== undefined && error._tag === "ScriptFailed") {
        return new ScriptFailed({
          script,
          message: `Builder ${script} failed`,
        });
      }

      return error._tag === "Internal" || script !== undefined
        ? failed()
        : error;
    })
  );
};

const apartFromItsRequest = <E>(
  { id, step, scope }: Operation,
  effect: Effect.Effect<void, E>
): Effect.Effect<void, E> =>
  effect.pipe(
    Effect.provideService(References.CurrentLogAnnotations, {
      operation: id,
      step: step._tag,
      [scope.resource]: scope.name,
    })
  );

type Make = Extract<Step, { readonly _tag: "make" }>;

type Resize = Extract<Step, { readonly _tag: "resize" }>;

interface Accepted {
  readonly sequence: number;
  readonly id: string;
  readonly leavesInstance: string | undefined;
}

const instanceLeftBy = (step: Step): string | undefined => {
  switch (step._tag) {
    case "make":
    case "start":
    case "stop":
    case "resize": {
      return step.machine.instance;
    }

    case "remove":
    case "publish":
    case "deleteCopy": {
      return undefined;
    }
  }
};

interface ActiveSession {
  readonly close: Deferred.Deferred<never, WrongState>;
  readonly done: Deferred.Deferred<undefined>;
}

type Settings = Pick<HostSettings, "id" | "bases">;

export const make = (
  config: Settings
): Effect.Effect<
  Interface,
  never,
  Runtime | Reaches | FileSystem.FileSystem | Path.Path | Scope.Scope
> =>
  Effect.gen(function* () {
    const runtime = yield* Runtime;
    const { traits } = runtime;
    const guest = connected(runtime);
    const provision = yield* provisioner(runtime);

    const settle = (machine: Target) =>
      runtime.settle === undefined
        ? Effect.void
        : Effect.flatMap(runtime.settle, (command) =>
            runInGuest(
              guest,
              "preparation",
              machine,
              command,
              Duration.seconds(30)
            )
          );

    const baseSources = Object.fromEntries(
      yield* Effect.forEach(config.bases, ([name, image]) =>
        Effect.promise(
          async () =>
            [
              name,
              Hex.encode(
                new Uint8Array(
                  await globalThis.crypto.subtle.digest(
                    "SHA-256",
                    new TextEncoder().encode(image)
                  )
                )
              ),
            ] as const
        )
      )
    );

    const reaches = yield* Reaches;
    const hostScope = yield* Effect.scope;
    const admitting = yield* Semaphore.make(1);
    const accepting = yield* Semaphore.make(1);

    const boot = Hex.encode(
      globalThis.crypto.getRandomValues(new Uint8Array(8))
    );

    const entries = new Map<string, Entry>();
    const scopes = new Map<string, Accepted>();
    const booting = new Map<string, MachineRef>();
    const sessions = new Map<string, Set<ActiveSession>>();

    const found = (machine: Ref, purpose?: "remove") =>
      machine.handle === undefined
        ? runtime
            .find(machine, purpose)
            .pipe(
              inTime(
                `the ${traits.runtime} runtime's search for machine ${machine.name}`
              )
            )
        : Effect.succeed(machine.handle);

    const copyHandle = (copy: Ref) => {
      if (!isId(copy.instance)) {
        return Effect.fail(
          new Internal({ message: "Invalid snapshot destination" })
        );
      }

      const handle = runtime.derivedCopyHandle(copy);

      return copy.handle === undefined || handle === copy.handle
        ? Effect.succeed(handle)
        : Effect.fail(
            new Internal({
              message:
                "Snapshot handle does not match its reserved destination",
            })
          );
    };

    const machineTarget = (machine: MachineRef) =>
      Effect.flatMap(found(machine), (handle) =>
        handle === undefined
          ? Effect.fail(missing(traits.runtime, machine))
          : Effect.succeed(sizedOf(machine, handle))
      );

    const shared = (copy: CopyDestination) => {
      const { storage } = copy;

      return runtime.shared !== undefined &&
        storage !== undefined &&
        isId(copy.instance) &&
        storage.instance === copy.instance &&
        storage.scope === runtime.shared.scope &&
        copy.handle === undefined
        ? Effect.succeed(runtime.shared)
        : Effect.fail(incompatible());
    };

    const copyDeleted = (copy: CopyDestination) =>
      Effect.gen(function* () {
        if (copy.storage !== undefined) {
          return yield* (yield* shared(copy)).remove(copy.storage);
        }

        return yield* runtime.deleteCopy({
          ...targetOf(copy, yield* copyHandle(copy)),
          ...(copy.handle === undefined ? { unconfirmed: true as const } : {}),
        });
      });

    const heldOf = (machine: MachineRef) =>
      found(machine).pipe(
        Effect.map((handle): Held[] =>
          handle === undefined
            ? []
            : [{ _tag: "found", machine: sizedOf(machine, handle) }]
        ),
        Effect.orElseSucceed((): Held[] => [{ _tag: "unread", machine }])
      );

    const heldBy = (machines: readonly MachineRef[]) =>
      Effect.suspend(() => {
        const boots = new Map(booting);

        return Effect.map(
          Effect.forEach(
            machines.filter(({ name }) => !boots.has(name)),
            heldOf,
            { concurrency: "unbounded" }
          ),
          (held): readonly Held[] => [
            ...held.flat(),
            ...boots
              .values()
              .map((machine): Held => ({ _tag: "booting", machine })),
          ]
        );
      });

    const room = Effect.fnUntraced(function* (
      action: Booting | "checkClone",
      machine: MachineRef,
      machines: readonly MachineRef[]
    ) {
      const { admission } = runtime;

      if (admission !== undefined) {
        yield* Effect.flatMap(
          heldBy(machines.filter(({ name }) => name !== machine.name)),
          (held) =>
            admission.admit({
              action,
              machine,
              machines: [
                ...held.filter((other) => other.machine.name !== machine.name),
                { _tag: "booting", machine },
              ],
            })
        ).pipe(
          inTime(
            `${action} ${machine.name}: the ${traits.runtime} runtime's admission check`
          )
        );
      }
    });

    const sizeFor = (machine: MachineRef, copy?: CopyRef) => {
      if (
        copy !== undefined &&
        (machine.memoryMiB < copy.memoryMiB || machine.diskGiB < copy.diskGiB)
      ) {
        return new Unsizable({
          message: `this snapshot needs at least ${copy.memoryMiB} MiB of RAM and ${copy.diskGiB} GiB of disk`,
        });
      }

      return runtime.checkSize(machine);
    };

    const unavailablePorts = (taken: readonly number[]) =>
      new Set([
        ...taken,
        ...[...entries.values()].flatMap(({ progress: { status, outcome } }) =>
          (status === "running" || status === "done") &&
          outcome.endpoint !== undefined
            ? [outcome.endpoint.port]
            : []
        ),
      ]);

    const checkClone = Effect.fn("Operations.checkClone")(function* ({
      machine,
      copy,
      machines,
      taken,
    }: Clone) {
      const refusal = sizeFor(machine, copy);

      if (refusal !== undefined) {
        return yield* refusal;
      }

      if (copy.storage === undefined) {
        const handle = yield* copyHandle(copy);
        yield* runtime.checkCopy(sizedOf(copy, handle));
      } else {
        if (copy.storage._tag !== "verified") {
          return yield* incompatible();
        }

        yield* (yield* shared(copy)).probe(copy.storage);
      }

      yield* room("checkClone", machine, machines);
      yield* reaches.available(unavailablePorts(taken));

      return null;
    });

    const admitted = (
      action: Booting,
      machine: MachineRef,
      machines: readonly MachineRef[]
    ) =>
      admitting.withPermits(1)(
        Effect.gen(function* () {
          yield* reaches.checkPort(action, machine);

          yield* room(action, machine, machines);
          yield* Effect.acquireRelease(
            Effect.sync(() => booting.set(machine.name, machine)),
            () => Effect.sync(() => booting.delete(machine.name))
          );
        })
      );

    const stateNow = (machine: Target, what: string) =>
      Effect.gen(function* () {
        const seen = stateIn(
          yield* runtime
            .observe([machine])
            .pipe(inTime(`the ${traits.runtime} runtime`)),
          machine
        );

        if (seen === "unknown") {
          return yield* new Internal({
            message: `the ${traits.runtime} runtime couldn't read machine ${machine.name}, so it isn't ${what}: try again`,
          });
        }

        return seen;
      });

    const originOf = (source: Source): Effect.Effect<Origin, HostError> =>
      Effect.gen(function* () {
        if (source._tag === "base") {
          const image = config.bases.get(source.base);

          if (
            image === undefined ||
            source.binding !== baseSources[source.base]
          ) {
            return yield* new NotOffered({
              message: `host ${config.id} no longer offers that source for base ${source.base}`,
              base: source.base,
            });
          }

          return { _tag: "image", image } as const;
        }

        const { copy } = source;
        const handle = yield* copyHandle(copy);

        return { _tag: "copy", copy: sizedOf(copy, handle) } as const;
      });

    const stoppedBuilder = (ref: MachineRef) =>
      Effect.gen(function* () {
        const machine = yield* machineTarget(ref);
        const seen = yield* stateNow(machine, "copied");

        if (seen === "missing") {
          return yield* missing(traits.runtime, machine);
        }

        if (seen !== "stopped") {
          return yield* new WrongState({
            message: `builder ${machine.name} is ${seen}; only a stopped builder can be published`,
            machine: machine.name,
            state: seen,
          });
        }

        return machine;
      });

    const withRoom = (
      action: Booting,
      machine: MachineRef,
      machines: readonly MachineRef[],
      act: Effect.Effect<void, HostError>
    ) =>
      Effect.scoped(Effect.andThen(admitted(action, machine, machines), act));

    const readied = (progress: Progress, machine: Target) =>
      Effect.gen(function* () {
        const hostKey = yield* prepare(guest, machine);

        progress.outcome = {
          ...progress.outcome,
          ...(hostKey === undefined ? {} : { hostKey }),
        };
      });

    const endSessions = Effect.fnUntraced(function* (
      name: string,
      leaving: Leaving
    ) {
      const active = sessions.get(name);

      if (active === undefined) {
        return;
      }

      yield* Effect.logInfo(
        `${leaving} ${name}: first ending active sessions (${active.size})`
      );

      const error = new WrongState({
        message: `machine ${name}'s ${leaving} ended this session`,
        machine: name,
        state: leavingPhase[leaving],
      });

      yield* Effect.forEach(
        [...active],
        ({ close, done }) =>
          Effect.andThen(Deferred.fail(close, error), Deferred.await(done)),
        { concurrency: "unbounded", discard: true }
      );
    });

    const beforeLeaving = (
      machine: Target,
      leaving: Leaving,
      hook: { readonly timeoutSeconds: number } | undefined,
      seen: Effect.Effect<MachineState, HostError>
    ) =>
      hook === undefined
        ? Effect.void
        : surviving(
            `the ${leaving} hook of ${machine.name}`,
            Effect.gen(function* () {
              if ((yield* seen) !== "running") {
                return;
              }

              yield* Effect.logInfo(
                `${leaving} ${machine.name}: running its ${leaving} hook, if its guest has one and has taken its identity, for at most ${hook.timeoutSeconds}s`
              );

              const { ending, output } = yield* leave(
                guest,
                machine,
                leaving,
                hook.timeoutSeconds
              );

              const warn = (reason: string) =>
                Effect.logWarning(
                  `${leaving} ${machine.name} goes on: its ${leaving} hook ${reason}; its last output:\n${lastLines(output)}`
                );

              switch (ending._tag) {
                case "exited": {
                  if (ending.code !== 0) {
                    yield* warn(`exited ${ending.code}`);
                  }

                  return;
                }

                case "cut": {
                  return yield* warn(`timed out after ${hook.timeoutSeconds}s`);
                }

                case "unended": {
                  return yield* warn(
                    `timed out after ${hook.timeoutSeconds}s and may still run in the guest: ${ending.why}`
                  );
                }
              }
            })
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `${leaving} ${machine.name} goes on: ${error.message}`
              )
            )
          );

    const relayed = (
      progress: Progress,
      machine: Target,
      port: number,
      taken: ReadonlySet<number>
    ) =>
      Effect.flatMap(reaches.open(machine, port, taken), (at) =>
        Effect.sync(() => {
          if (Option.isSome(at) && at.value !== port) {
            progress.outcome = {
              ...progress.outcome,
              endpoint: reaches.endpoint(at.value),
            };
          }
        })
      );

    const allocation = (machine: Sized, known: Sizes = machine) =>
      runtime.sizes(machine).pipe(
        inTime(
          `the ${traits.runtime} runtime's read of ${machine.name}'s sizes`
        ),
        Effect.map((read) => sizedBy(known, read))
      );

    const resized = (progress: Progress, step: Resize) =>
      Effect.gen(function* () {
        const { name } = step.machine;
        const { to } = step;

        const refusal =
          sizeRefusal(traits, name, step.machine, to) ?? runtime.checkSize(to);

        if (refusal !== undefined) {
          return yield* refusal;
        }

        const machine = yield* machineTarget(step.machine);
        const seen = yield* stateNow(machine, "resized");

        if (seen === "missing") {
          return yield* missing(traits.runtime, machine);
        }

        const before = yield* allocation(machine);
        const shrinking = sizeRefusal(traits, name, before, to);

        if (shrinking !== undefined) {
          progress.outcome = { ...progress.outcome, sizes: before };

          return yield* shrinking;
        }

        if (seen === "running") {
          yield* endSessions(name, "stop");
          yield* beforeLeaving(
            machine,
            "stop",
            step.hook,
            Effect.succeed(seen)
          );
          yield* runtime.stop(machine);
          progress.outcome = { ...progress.outcome, stoppedForResize: true };
        }

        const result = yield* Effect.exit(runtime.resize(machine, to));

        const given = Exit.isSuccess(result);
        const known = given ? to : before;

        const outcome = yield* allocation(machine, known).pipe(
          Effect.map((sizes) => ({ sizes })),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning(
                `resize ${name}: couldn't read its sizes back, so the host keeps ${given ? "those asked" : "those it had"}: ${error.message}`
              ),
              given
                ? { sizes: to }
                : { sizes: before, reservedMiB: to.memoryMiB }
            )
          )
        );

        progress.outcome = { ...progress.outcome, ...outcome };

        yield* result;
      });

    const made = (
      progress: Progress,
      step: Make,
      port: number
    ): Effect.Effect<void, HostError> =>
      Effect.gen(function* () {
        const { machine, source, machines, authorizedKeys, taken } = step;

        const refusal = sizeFor(
          machine,
          source._tag === "copy" ? source.copy : undefined
        );

        if (refusal !== undefined) {
          return yield* refusal;
        }

        const { handle, sizes } = yield* Effect.scoped(
          Effect.gen(function* () {
            const admit = admitted("createMachine", machine, machines);

            if (source._tag === "copy" && source.copy.storage !== undefined) {
              const { storage } = source.copy;

              if (storage._tag !== "verified") {
                return yield* incompatible();
              }

              const copies = yield* shared(source.copy);
              yield* admit;

              return yield* copies.make(
                machine,
                storage,
                port,
                tracking(progress)
              );
            }

            const origin = yield* originOf(source);
            yield* admit;

            return yield* runtime.make(machine, origin, port);
          })
        );

        const ref = targetOf(machine, handle);

        progress.outcome = { ...progress.outcome, handle, sizes };

        yield* relayed(progress, ref, port, new Set(taken));

        if (step.builder !== undefined) {
          progress.outcome = { ...progress.outcome, buildStep: "preparation" };
        }

        yield* provision(ref);
        yield* settle(ref);

        if (source._tag === "base") {
          yield* prepareBase(guest, ref);
        }

        yield* rotate(guest, ref);

        if (step.builder !== undefined) {
          yield* prepare(guest, ref, "builder");
        }

        if (step.builder?.setup !== undefined) {
          progress.outcome = { ...progress.outcome, buildStep: "setup" };
          yield* runSetup(guest, ref, step.builder.setup, authorizedKeys);
        } else if (authorizedKeys !== undefined) {
          yield* addMissingKeys(guest, ref, authorizedKeys);
        }

        if (step.builder === undefined) {
          yield* newIdentity(guest, ref);
          yield* readied(progress, ref);
        } else if (runtime.sealBuilder !== undefined) {
          progress.outcome = { ...progress.outcome, buildStep: "preparation" };
          yield* runInGuest(
            guest,
            "preparation",
            ref,
            runtime.sealBuilder,
            Duration.seconds(30)
          );
        }

        progress.outcome = { ...progress.outcome, prepared: true };
      });

    const perform = (
      progress: Progress,
      step: Exclude<Step, Make>
    ): Effect.Effect<void, HostError> => {
      const cleared = Effect.sync(() => {
        progress.outcome = { ...progress.outcome, cleared: true };
      });

      switch (step._tag) {
        case "start": {
          const { machines } = step;

          return Effect.gen(function* () {
            const machine = yield* machineTarget(step.machine);
            const seen = yield* stateNow(machine, "started");

            if (seen === "missing") {
              return yield* missing(traits.runtime, machine);
            }

            const sizes = yield* allocation(machine);
            progress.outcome = { ...progress.outcome, sizes };

            const { port } = step.machine;

            const taken = new Set(
              machines.flatMap((other) =>
                other.port === undefined ? [] : [other.port]
              )
            );

            const started = Effect.andThen(
              port === undefined
                ? Effect.void
                : relayed(progress, machine, port, taken),
              runtime.start(machine)
            );

            yield* seen === "running"
              ? started
              : withRoom(
                  "startMachine",
                  { ...step.machine, handle: machine.handle, ...sizes },
                  machines,
                  started
                );

            yield* settle(machine);
            yield* readied(progress, machine);
          });
        }

        case "stop": {
          const { hook } = step;

          return Effect.gen(function* () {
            yield* endSessions(step.machine.name, "stop");
            const machine = yield* machineTarget(step.machine);

            yield* beforeLeaving(
              machine,
              "stop",
              hook,
              stateNow(machine, "given its stop hook")
            );
            yield* runtime.stop(machine);
          });
        }

        case "remove": {
          const { hook } = step;

          return Effect.gen(function* () {
            const { name, instance } = step.machine;
            yield* endSessions(name, "delete");
            const handle = yield* found(step.machine, "remove");

            const machine =
              handle === undefined ? undefined : targetOf(step.machine, handle);

            if (machine !== undefined) {
              yield* beforeLeaving(
                machine,
                "delete",
                hook,
                stateNow(machine, "given its delete hook")
              );
            }

            yield* runtime.delete({ name, instance, handle });
            yield* reaches.close(step.machine);
          });
        }

        case "resize": {
          return resized(progress, step);
        }

        case "publish": {
          const { copy } = step;

          const discarded = Effect.andThen(copyDeleted(copy), cleared).pipe(
            Effect.ignore
          );

          return Effect.gen(function* () {
            if (copy.storage === undefined) {
              if (runtime.shared !== undefined) {
                return yield* incompatible();
              }

              yield* copyHandle(copy);
            }

            const machine = yield* Effect.tapError(
              stoppedBuilder(step.machine),
              () => cleared
            );

            if (copy.storage !== undefined) {
              if (copy.storage._tag !== "reserved") {
                return yield* incompatible();
              }

              const storage = yield* (yield* shared(copy))
                .publish(machine, copy.storage, tracking(progress))
                .pipe(Effect.onError(() => discarded));

              progress.outcome = { ...progress.outcome, storage };

              return;
            }

            const handle = yield* runtime
              .publish(machine, copy)
              .pipe(Effect.onError(() => discarded));

            progress.outcome = { ...progress.outcome, handle };
          });
        }

        case "deleteCopy": {
          return copyDeleted(step.copy);
        }
      }
    };

    const reported = (id: string, progress: Progress | undefined): Report =>
      progress === undefined
        ? { id, boot, status: "absent", outcome: {} }
        : {
            id,
            boot,
            status: progress.status,
            ...(progress.status === "running" && progress.transfer !== undefined
              ? { transfer: progress.transfer }
              : {}),
            outcome: progress.outcome,
            ...(progress.error === undefined ? {} : { error: progress.error }),
          };

    const claimed = (progress: Progress, step: Make) =>
      Effect.match(reaches.claim(step.machine, unavailablePorts(step.taken)), {
        onFailure: (error) => ({
          work: Effect.fail<HostError>(error),
          release: Effect.void,
        }),
        onSuccess: ({ port, release }) => {
          progress.outcome = { endpoint: reaches.endpoint(port) };

          return { work: made(progress, step, port), release };
        },
      });

    const forgetting = (id: string) =>
      Effect.suspend(() => {
        const before = entries.get(id);

        return before === undefined
          ? Effect.void
          : Effect.andThen(
              Fiber.interrupt(before.fiber),
              Effect.sync(() => entries.delete(id))
            );
      });

    const admitSession = Effect.fnUntraced(function* (name: string) {
      const active: ActiveSession = {
        close: yield* Deferred.make<never, WrongState>(),
        done: yield* Deferred.make<undefined>(),
      };

      yield* Effect.addFinalizer(() => {
        const current = sessions.get(name);
        current?.delete(active);

        if (current?.size === 0) {
          sessions.delete(name);
        }

        return Effect.asVoid(Deferred.succeed(active.done, undefined));
      });

      const key = keyOf({ resource: "machine", name });

      const register = accepting.withPermit(
        Effect.sync(() => {
          const held = scopes.get(key);
          const step = held === undefined ? undefined : entries.get(held.id);

          if (step?.progress.status === "running") {
            return step.fiber;
          }

          sessions.set(name, (sessions.get(name) ?? new Set()).add(active));

          return undefined;
        })
      );

      while (true) {
        const step = yield* register;

        if (step === undefined) {
          return active.close;
        }

        yield* Fiber.await(step);
      }
    });

    const accept = (operation: Operation, before: string | undefined) =>
      Effect.gen(function* () {
        const { id, step, scope, sequence } = operation;
        const name = `${step._tag} ${keyOf(scope)}`;

        const progress: Progress = {
          status: "running",
          outcome: {},
          transfer: undefined,
          error: undefined,
        };

        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const { work, release } =
              step._tag === "make"
                ? yield* claimed(progress, step)
                : { work: perform(progress, step), release: Effect.void };

            const fiber = yield* Effect.forkIn(
              apartFromItsRequest(
                operation,
                Effect.onExit(
                  privateStep(
                    step,
                    progress,
                    before === undefined
                      ? work
                      : Effect.andThen(
                          Effect.uninterruptible(forgetting(before)),
                          work
                        )
                  ),
                  (exit) =>
                    Effect.andThen(
                      Exit.isSuccess(exit) ? Effect.void : release,
                      ended(progress, id, name, exit)
                    )
                )
              ),
              hostScope
            );

            entries.set(id, {
              scope,
              fiber,
              progress,
            });
            scopes.set(keyOf(scope), {
              sequence,
              id,
              leavesInstance: instanceLeftBy(step),
            });

            return reported(id, progress);
          })
        );
      });

    const run: Interface["run"] = (operation) =>
      accepting.withPermits(1)(
        Effect.gen(function* () {
          const same = entries.get(operation.id);

          if (same !== undefined) {
            return reported(operation.id, same.progress);
          }

          if (operation.boot !== boot) {
            return yield* new Conflict({
              message: `operation ${operation.id} is for boot ${operation.boot}, and this host is ${boot}`,
            });
          }

          const at = scopes.get(keyOf(operation.scope));

          if (at !== undefined && operation.sequence <= at.sequence) {
            return yield* new Conflict({
              message: `operation ${operation.id} is number ${operation.sequence} on ${keyOf(operation.scope)}, and this host has seen ${at.sequence}`,
            });
          }

          return yield* accept(operation, at?.id);
        })
      );

    const wait: Interface["wait"] = (id) =>
      Effect.suspend(() => {
        const entry = entries.get(id);

        return entry === undefined
          ? Effect.succeed(reported(id, undefined))
          : Effect.map(
              Effect.timeoutOption(Fiber.await(entry.fiber), reportWait),
              () => reported(id, entry.progress)
            );
      });

    const cancel: Interface["cancel"] = (id) =>
      Effect.suspend(() => {
        const fiber = entries.get(id)?.fiber;

        return fiber === undefined
          ? Effect.void
          : Effect.asVoid(Effect.forkIn(Fiber.interrupt(fiber), hostScope));
      });

    const collect: Interface["collect"] = (id) =>
      Effect.sync(() => {
        if (entries.get(id)?.progress.status !== "running") {
          entries.delete(id);
        }
      });

    const sessionTarget = Effect.fnUntraced(function* (ref: MachineRef) {
      const machine = yield* machineTarget(ref);
      const seen = yield* stateNow(machine, "connected");

      if (seen === "missing") {
        return yield* missing(traits.runtime, machine);
      }

      if (seen !== "running") {
        return yield* new WrongState({
          message: `machine ${machine.name} is ${seen}, and a session runs only in a running machine: start it first`,
          machine: machine.name,
          state: seen,
        });
      }

      return machine;
    });

    const session: Interface["session"] = Effect.fn("Operations.session")(
      function* (ref, upgrade) {
        const close = yield* admitSession(ref.name).pipe(
          inTime(`session admission for ${ref.name}`)
        );

        yield* Effect.raceFirst(
          Deferred.await(close),
          sessionTarget(ref).pipe(
            inTime(`the host's read of ${ref.name}`),
            Effect.flatMap((machine) => guest.session(machine, upgrade))
          )
        );
      },
      Effect.scoped,
      Effect.catchDefect(() =>
        Effect.fail(
          new Internal({ message: "The host could not serve the session" })
        )
      )
    );

    const observed = (targets: readonly Target[]) =>
      targets.length === 0
        ? Effect.succeed<Observed>(new Map())
        : runtime
            .observe(targets)
            .pipe(inTime(`the ${traits.runtime} runtime`));

    const readAlone = (machine: Ref) =>
      Effect.flatMap(found(machine), (handle) =>
        handle === undefined
          ? Effect.succeed<MachineState>("missing")
          : Effect.map(observed([targetOf(machine, handle)]), (seen) =>
              stateIn(seen, machine)
            )
      ).pipe(
        inTime(`the ${traits.runtime} runtime's read of ${machine.name}`),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning(`read ${machine.name}: ${error.message}`),
            "unknown" as const
          )
        ),
        Effect.map((seen) => [machine.name, seen] as const)
      );

    const reading: Interface["read"] = (machines) =>
      surviving(
        `the ${traits.runtime} runtime's read`,
        Effect.gen(function* () {
          const [seen, alone] = yield* Effect.all(
            [
              observed(
                machines.flatMap((machine) =>
                  machine.handle === undefined
                    ? []
                    : [targetOf(machine, machine.handle)]
                )
              ),
              Effect.forEach(
                machines.filter(({ handle }) => handle === undefined),
                readAlone,
                { concurrency: "unbounded" }
              ),
            ],
            { concurrency: "unbounded" }
          );

          const resolved = new Map(alone);

          return new Map(
            machines.map(({ name }) => [
              name,
              resolved.get(name) ?? stateIn(seen, { name }),
            ])
          );
        })
      );

    const reachable = ({ name, instance }: MachineRef) => {
      const last = scopes.get(keyOf({ resource: "machine", name }));

      return last === undefined || last.leavesInstance === instance;
    };

    const recheck = yield* Recheck.make({
      found,
      accepting,
      reachable,
    });

    return {
      boot,
      baseSources,
      checkClone,
      run,
      wait,
      cancel,
      collect,
      read: reading,
      sizes: (machine) =>
        Effect.flatMap(machineTarget(machine), (target) => allocation(target)),
      capacity: (machines) =>
        Effect.flatMap(heldBy(machines), runtime.capacity).pipe(
          inTime(`the ${traits.runtime} runtime`)
        ),
      adopt: recheck.adopt,
      session,
    } satisfies Interface;
  });

export const layer = (
  config: Settings
): Layer.Layer<
  Operations,
  never,
  Runtime | Reaches | FileSystem.FileSystem | Path.Path
> => Layer.effect(Operations, make(config));
