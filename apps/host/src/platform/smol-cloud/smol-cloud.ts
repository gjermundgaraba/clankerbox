import {
  fitted,
  formatSizes,
  givenSizes,
  idLength,
  isId,
} from "@clankerbox/host-contract/traits";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  Capacity,
  Conflict,
  Internal,
  Unsizable,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  HostError,
  Reading,
  Sizing,
  Missing,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  Deferred,
  Duration,
  Effect,
  Layer,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { Scope, FileSystem } from "effect";
import { Hex } from "effect/encoding";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";

import {
  targetOf,
  CannotStart,
  missing,
  missingCheckpoint,
  Runtime,
  unshared,
} from "../../runtime.ts";
import type {
  Command,
  Execution,
  Handle,
  Identity,
  Interface,
  MachineState,
  Observed,
  Origin,
  Sizes,
  Target,
} from "../../runtime.ts";
import { publishAddress } from "../../settings.ts";
import type { HostSettings } from "../../settings.ts";
import {
  KeyedApiUrl,
  apiKey,
  bounded,
  providerErrors,
  sentUntilHeld,
  triesAfterLoss,
  untilRest,
} from "../provider-http.ts";
import { rented } from "../tombstones.ts";
import type { Found, MarkedMachine } from "../tombstones.ts";
import * as Api from "./api.ts";
import type { ApiError, MachineRecord, Refused } from "./api.ts";
import { traits as traitsOf } from "./traits.ts";
import { tunnel } from "./tunnel.ts";

export const defaultApi = "https://api.smolmachines.com";

export const SmolCloudSettings = Schema.Struct({
  apiKeyFile: Schema.String.check(Schema.isNonEmpty()),
  api: Schema.optionalKey(KeyedApiUrl),
  ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

export type SmolCloudSettings = typeof SmolCloudSettings.Type;

const providerNameCap = 63;

const hostPrefix = (hostId: string) => `cbx-${hostId}-`;

const longestHostId = providerNameCap - hostPrefix("").length - idLength;

const idleStopSeconds = 86_400;

const bodyLimit = 1024 * 1024;

const unstageTimeout = Duration.seconds(30);

const poll = Duration.seconds(1);

type Goal = "running" | "stopped" | "gone";

type Move = Api.Verb | "delete" | "wait" | "done" | "stuck" | "missing";

const moves: Readonly<Record<Goal, Readonly<Record<string, Move>>>> = {
  running: {
    started: "done",
    running: "done",
    stopped: "start",
    created: "start",
    missing: "missing",
    deleted: "missing",
  },
  stopped: {
    started: "stop",
    running: "stop",
    stopped: "done",
    created: "done",
    missing: "done",
    deleted: "done",
  },
  gone: { missing: "done", deleted: "done" },
};

const transitional = new Set(["creating", "pausing", "starting", "stopping"]);

const checkpointEnds = new Set(["available", "failed"]);

const fromApi = (error: { readonly _tag: string }): error is ApiError =>
  error instanceof Api.Refused ||
  providerErrors.some((type) => error instanceof type);

const standingAfter = 3;

class HeldByFork extends Schema.TaggedError<
  HeldByFork,
  { readonly brand: unique symbol }
>()("HeldByFork", {
  forks: Schema.Array(Schema.String),
}) {}

type Stands<E> = (refusal: Refused) => Effect.Effect<void, E | ApiError>;

interface Conflicted {
  readonly state: string;
  readonly times: number;
  readonly refusal: Refused;
}

const moveOf = (goal: Goal, state: string): Move => {
  const move = moves[goal][state];

  if (move !== undefined) {
    return move;
  }

  if (transitional.has(state)) {
    return "wait";
  }

  return goal === "gone" ? "delete" : "stuck";
};

const stateOf = (record: MachineRecord | undefined): MachineState => {
  switch (record?.state) {
    case undefined:
    case "deleted": {
      return "missing";
    }

    case "started":
    case "running": {
      return "running";
    }

    case "stopped":
    case "created":
    case "error":
    case "paused": {
      return "stopped";
    }

    default: {
      return "unknown";
    }
  }
};

const isGone = (error: ApiError) =>
  error._tag === "Refused" && error.status === 404;

const isConflict = (error: { readonly _tag: string }): error is Refused =>
  error instanceof Api.Refused && error.status === 409;

const retryable = (error: { readonly _tag: string }): error is Refused =>
  error instanceof Api.Refused && error.retryable;

const oversized = (error: Refused) =>
  error.status === 422 && error.detail.startsWith("machine size exceeds");

const internal = (what: string) => (error: ApiError) =>
  new Internal({ message: `${what}: ${error.message}` });

const autoStopSeconds = (account: Api.Account) =>
  account.plan.allowAlwaysOn ? 0 : idleStopSeconds;

const perMachine = (account: Api.Account) => ({
  cpu: account.effectiveMaxCpus,
  ramMib: account.effectiveMaxMemoryMb,
  diskGib: account.effectiveMaxDiskGb,
});

const planned = (machine: Identity & Sizes, account: Api.Account) => {
  const given = traitsOf(perMachine(account));

  return fitted(given, machine)
    ? Effect.void
    : Effect.fail(
        new Unsizable({
          message: `make ${machine.name}: the account's plan now gives ${givenSizes(given)}, and ${machine.name} was asked ${formatSizes(machine)}`,
        })
      );
};

const waited = (error: ApiError) =>
  Effect.sleep(
    error._tag === "Refused" ? Duration.seconds(error.retryAfterSeconds) : poll
  );

const holds = (record: MachineRecord, asked: Api.Sizes) =>
  (asked.cpus ?? record.resources.cpus) === record.resources.cpus &&
  (asked.memoryMb ?? record.resources.memoryMb) === record.resources.memoryMb &&
  (asked.diskGb ?? record.resources.diskGb) === record.resources.diskGb;

const resourcesOf = (sizes: Sizing): Api.Sizes => ({
  cpus: sizes.cpu,
  memoryMb: sizes.ramMib,
  diskGb: sizes.diskGib,
});

const sizesOf = (record: MachineRecord, asked: Sizes): Sizes => ({
  cpu: record.resources.cpus,
  ramMib: record.resources.memoryMb,
  diskGib: record.resources.diskGb ?? asked.diskGib,
});

const encoder = new TextEncoder();

const asciiLengths = Array.from(
  { length: 0x80 },
  (_, code) => JSON.stringify(String.fromCodePoint(code)).length - 2
);

const characterLength = (character: string): number => {
  const code = character.codePointAt(0) ?? 0;

  if (code < 0x80) {
    return asciiLengths[code] ?? 6;
  }

  return code >= 0xd8_00 && code <= 0xdf_ff
    ? 6
    : encoder.encode(character).length;
};

const pieces = (text: string, room: number): readonly string[] => {
  const chunks: string[] = [];
  let chunk = "";
  let used = 0;

  for (const character of text) {
    const length = characterLength(character);

    if (used + length > room && chunk !== "") {
      chunks.push(chunk);
      chunk = "";
      used = 0;
    }

    chunk += character;
    used += length;
  }

  return chunk === "" ? chunks : [...chunks, chunk];
};

const bodyLength = (body: Api.ExecBody) =>
  encoder.encode(JSON.stringify(body)).length;

const stagedStdin = () =>
  `/dev/shm/clankerbox-stdin-${Hex.encode(globalThis.crypto.getRandomValues(new Uint8Array(8)))}`;

export const make = (
  settings: SmolCloudSettings,
  host: Pick<HostSettings, "id" | "stateDir" | "listen" | "publish">,
  api: Api.Api,
  sockets: Socket.WebSocketConstructor["Service"]
): Effect.Effect<Interface, Internal, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const traits = traitsOf(
      perMachine(
        yield* Effect.mapError(
          api.account,
          internal("couldn't read the account's plan")
        )
      )
    );

    const prefix = hostPrefix(host.id);
    const nameOf = (instance: string) => `${prefix}${instance}`;

    const instanceOf = (name: string | null | undefined) => {
      const rest =
        name?.startsWith(prefix) === true ? name.slice(prefix.length) : "";

      return isId(rest) ? rest : undefined;
    };

    const markedMachine = (marks: Api.Marks) =>
      instanceOf(marks.name) !== undefined;

    const listed = api.machines(markedMachine);

    const checkpointsOf = (handles: ReadonlySet<string>) =>
      api.checkpoints(
        ({ machineId }) => machineId !== undefined && handles.has(machineId)
      );

    const record = (handle: Handle) =>
      api.machine(handle).pipe(Effect.catchIf(isGone, () => Effect.undefined));

    const atRest = (handle: Handle) =>
      untilRest(
        api.machine(handle),
        (found) => !transitional.has(found.state),
        poll
      );

    const resized = (machine: Target, asked: Api.Sizes) =>
      sentUntilHeld({
        send: api.resize(machine.handle, asked),
        rested: atRest(machine.handle),
        holds: (found) => holds(found, asked),
        unheld: (found) =>
          new Internal({
            message: `smol cloud answered none of ${triesAfterLoss} resizes of ${machine.name}, and holds it at ${found.resources.cpus} CPUs, ${found.resources.memoryMb} MiB and ${found.resources.diskGb ?? "an unknown"} GiB of disk`,
          }),
      });

    const resizing = (machine: Target, to: Sizing) =>
      resized(machine, resourcesOf(to)).pipe(
        Effect.catchIf(fromApi, (error) =>
          Effect.fail(
            error._tag === "Refused" &&
              (error.status === 400 || error.status === 422)
              ? new Unsizable({
                  message: `resize ${machine.name}: ${error.detail}`,
                })
              : internal(`resize ${machine.name}`)(error)
          )
        )
      );

    const atLimit = Effect.map(
      Effect.all([api.account, api.inUse], { concurrency: "unbounded" }),
      ([account, inUse]) =>
        inUse.startedMachines >= account.effectiveMaxConcurrentMachines ||
        inUse.machines >= account.effectiveMaxMachines
    );

    const failed =
      (what: string) =>
      (error: ApiError): Effect.Effect<never, Capacity | Internal> => {
        if (
          error._tag === "Refused" &&
          (error.status === 402 || error.code === "insufficient_capacity")
        ) {
          return Effect.fail(
            new Capacity({ message: `${what}: ${error.message}` })
          );
        }

        if (
          error._tag === "Refused" &&
          error.status === 422 &&
          !oversized(error)
        ) {
          return Effect.flatMap(
            Effect.orElseSucceed(atLimit, () => false),
            (full) =>
              Effect.fail(
                full
                  ? new Capacity({
                      message: `${what}: the account is at its limits: ${error.message}`,
                    })
                  : internal(what)(error)
              )
          );
        }

        return Effect.fail(internal(what)(error));
      };

    const rested = (handle: Handle) =>
      untilRest(
        record(handle),
        (found) => !transitional.has(found?.state ?? "missing"),
        poll
      );

    const sent = (machine: Target, move: Api.Verb | "delete", state: string) =>
      sentUntilHeld({
        send: (move === "delete"
          ? api.deleteMachine(machine.handle)
          : api.act(machine.handle, move)
        ).pipe(Effect.catchIf(isGone, () => Effect.void)),
        rested: rested(machine.handle),
        holds: (found) => (found?.state ?? "missing") !== state,
        unheld: () =>
          new Internal({
            message: `smol cloud answered none of ${triesAfterLoss} ${move}s of ${machine.name}, and holds it ${state}`,
          }),
      });

    const settle = <E extends { readonly _tag: string }>(
      machine: Target,
      goal: Goal,
      stands: Stands<E>,
      conflicted?: Conflicted
    ): Effect.Effect<void, ApiError | Internal | Missing | WrongState | E> =>
      Effect.gen(function* () {
        const found = yield* record(machine.handle);
        const state = found?.state ?? "missing";
        const move = moveOf(goal, state);

        if (move === "done") {
          return;
        }

        if (move === "missing") {
          return yield* missing(traits.runtime, machine);
        }

        if (move === "stuck") {
          return yield* new WrongState({
            message: `${machine.name} is ${state} at smol cloud, and can't be brought ${goal} from there`,
            machine: machine.name,
            state,
          });
        }

        if (move === "wait") {
          yield* Effect.sleep(poll);

          return yield* settle(machine, goal, stands);
        }

        const times = conflicted?.state === state ? conflicted.times : 0;

        if (conflicted !== undefined && times >= standingAfter) {
          return yield* isConflict(conflicted.refusal)
            ? new WrongState({
                message: `smol cloud refused to ${move} ${machine.name} ${times} times while it stayed ${state}: ${conflicted.refusal.detail}`,
                machine: machine.name,
                state,
              })
            : Effect.fail(conflicted.refusal);
        }

        const refusal = yield* sent(machine, move, state).pipe(
          Effect.as(undefined),
          Effect.catchIf(isConflict, (error) =>
            Effect.andThen(stands(error), Effect.as(waited(error), error))
          ),
          Effect.catchIf(retryable, (error) => Effect.as(waited(error), error))
        );

        return yield* settle(
          machine,
          goal,
          stands,
          refusal === undefined
            ? undefined
            : { state, times: times + 1, refusal }
        );
      });

    const toward = <E extends { readonly _tag: string } = never>(
      machine: Target,
      goal: Goal,
      stands: Stands<E> = () => Effect.void
    ) => {
      const refused = failed(
        `${goal === "gone" ? "delete" : goal} ${machine.name}`
      );

      return settle(machine, goal, stands).pipe(
        Effect.catchIf(fromApi, refused)
      );
    };

    const names = new Map<string, string>();

    const told = (
      machines: ReadonlyArray<Pick<Identity, "name" | "instance">>
    ) =>
      Effect.sync(() => {
        for (const { name, instance } of machines) {
          names.set(instance, name);
        }
      });

    const forkNamed = (found: MachineRecord) => {
      const instance =
        found.name?.startsWith(prefix) === true
          ? found.name.slice(prefix.length)
          : undefined;

      if (instance === undefined) {
        return `${found.name ?? found.id} at smol cloud, which this host didn't make`;
      }

      return (
        names.get(instance) ??
        `${found.name}, smol cloud's name for a machine of this host's that the host hasn't read since it started`
      );
    };

    const forksOf = (machine: Target) =>
      Effect.map(listed, (all) =>
        all
          .filter(
            (found) =>
              found.parentMachineId === machine.handle &&
              found.state !== "deleted"
          )
          .map(forkNamed)
      );

    const heldByFork: (machine: Target) => Stands<HeldByFork> =
      (machine) => () =>
        Effect.flatMap(forksOf(machine), (forks) =>
          forks.length === 0
            ? Effect.void
            : Effect.fail(new HeldByFork({ forks }))
        );

    const warnedHeld = new Set<Handle>();

    const stoppedWhileHeld = (machine: Target) =>
      Effect.flatMap(record(machine.handle), (found) => {
        const state = found?.state ?? "missing";

        if (state !== "started" && state !== "running") {
          return Effect.succeed(`it stays ${state}`);
        }

        return sent(machine, "stop", state).pipe(
          Effect.as(
            "it is stopped meanwhile, which smol cloud's price list bills for its disk alone"
          ),
          Effect.catch((error) =>
            Effect.succeed(
              `its stop failed, so it may still run and bill: ${error.message}`
            )
          )
        );
      });

    const heldUp = (machine: Target, held: HeldByFork) =>
      Effect.gen(function* () {
        const meanwhile = yield* stoppedWhileHeld(machine);
        const message = `smol cloud won't delete ${machine.name} while a fork of it lives: ${held.forks.join("; ")}. Delete the fork, and the delete goes through at the first check after; ${meanwhile}`;

        if (warnedHeld.has(machine.handle)) {
          yield* Effect.logDebug(message);
        } else {
          warnedHeld.add(machine.handle);
          yield* Effect.logWarning(message);
        }

        return yield* new Internal({ message });
      });

    const settled = (machine: Target, goal: Goal) =>
      bounded(
        "smol cloud",
        `bringing ${machine.name} ${goal}`
      )(toward(machine, goal));

    const lenders = new Map<Handle, Semaphore.Semaphore>();

    const lenderOf = (source: Target) => {
      const known = lenders.get(source.handle);

      if (known !== undefined) {
        return known;
      }

      const lender = Semaphore.makeUnsafe(1);

      lenders.set(source.handle, lender);

      return lender;
    };

    const lent = <A, E>(source: Target, copy: Effect.Effect<A, E>) =>
      Semaphore.withPermit(
        lenderOf(source),
        Effect.gen(function* () {
          const found = yield* Effect.mapError(
            record(source.handle),
            internal(`the read of ${source.name}`)
          );

          if (stateOf(found) !== "stopped") {
            return yield* copy;
          }

          yield* toward(source, "running");

          return yield* copy.pipe(
            Effect.ensuring(
              Effect.ignore(toward(source, "stopped"), {
                log: "Warn",
                message: `couldn't stop ${source.name} again after copying it, so it runs until the control plane's next check stops it`,
              })
            )
          );
        })
      );

    const byName = (name: string) =>
      Effect.map(listed, (all) => all.find((found) => found.name === name)?.id);

    const creation = (
      machine: Identity & Sizes,
      origin: Origin,
      account: Api.Account
    ): Effect.Effect<MachineRecord, ApiError> => {
      const name = nameOf(machine.instance);

      switch (origin._tag) {
        case "image": {
          return api.create({
            name,
            image: origin.image,
            sizes: {
              cpus: machine.cpu,
              memoryMb: machine.ramMib,
              diskGb: machine.diskGib,
            },
            ttlSeconds: settings.ttlSeconds,
            autoStopSeconds: autoStopSeconds(account),
          });
        }

        case "checkpoint": {
          return api.restore(
            origin.checkpoint.handle,
            name,
            autoStopSeconds(account)
          );
        }

        case "machine": {
          return api.branch(origin.machine.handle, name);
        }
      }
    };

    const created = (
      machine: Identity,
      send: Effect.Effect<MachineRecord, ApiError>
    ): Effect.Effect<Handle, ApiError> => {
      const named = byName(nameOf(machine.instance));

      return sentUntilHeld({
        send: send.pipe(
          Effect.catchIf(retryable, (refused) =>
            Effect.andThen(waited(refused), Effect.fail(refused))
          ),
          Effect.map(({ id }) => id)
        ),
        lost: retryable,
        rested: Effect.andThen(Effect.sleep(poll), named),
        holds: (found): found is Handle => found !== undefined,
        unheld: (_, last) => last,
      }).pipe(
        Effect.catchIf(isConflict, (conflict) =>
          Effect.andThen(
            waited(conflict),
            Effect.filterOrFail(
              named,
              (handle): handle is Handle => handle !== undefined,
              () => conflict
            )
          )
        )
      );
    };

    const checkpointAtRest = (checkpoint: Handle) =>
      untilRest(
        api.checkpoint(checkpoint),
        ({ status }) => checkpointEnds.has(status),
        poll
      );

    const checkpointDeleted = (
      checkpoint: Handle,
      refusedAtRest = 0
    ): Effect.Effect<void, ApiError> =>
      api.deleteCheckpoint(checkpoint).pipe(
        Effect.catchIf(isConflict, (refusal) =>
          Effect.flatMap(api.checkpoint(checkpoint), ({ status }) => {
            if (!checkpointEnds.has(status)) {
              return Effect.andThen(
                checkpointAtRest(checkpoint),
                checkpointDeleted(checkpoint, refusedAtRest)
              );
            }

            return refusedAtRest + 1 >= standingAfter
              ? Effect.fail(refusal)
              : Effect.andThen(
                  waited(refusal),
                  checkpointDeleted(checkpoint, refusedAtRest + 1)
                );
          })
        ),
        Effect.catchIf(isGone, () => Effect.void)
      );

    const pruned = (machine: Target, checkpoint: Handle) =>
      checkpointDeleted(checkpoint).pipe(
        Effect.mapError(
          internal(
            `delete checkpoint ${checkpoint} of ${machine.name}, which no row keeps`
          )
        )
      );

    const unkept = (machine: Target, keep: ReadonlySet<Handle>) =>
      Effect.flatMap(
        Effect.mapError(
          checkpointsOf(new Set([machine.handle])),
          internal(`the checkpoints of ${machine.name}`)
        ),
        (all) =>
          Effect.forEach(
            all.filter(
              (checkpoint) =>
                checkpoint.machineId === machine.handle &&
                !keep.has(checkpoint.id)
            ),
            (checkpoint) => pruned(machine, checkpoint.id),
            { discard: true }
          )
      );

    const available = (machine: Target, checkpoint: Handle) =>
      Effect.map(
        Effect.mapError(
          checkpointAtRest(checkpoint),
          internal(`capture ${machine.name}`)
        ),
        ({ status }) => status === "available"
      );

    const streamed = (
      machine: Target,
      body: Api.ExecBody
    ): Effect.Effect<Execution, Internal, Scope.Scope> =>
      Effect.gen(function* () {
        const what = `exec in ${machine.name}`;

        const frames = yield* Effect.mapError(
          api.exec(machine.handle, body),
          internal(what)
        );

        const exit = yield* Deferred.make<number, Internal>();

        const output = frames.pipe(
          Stream.mapError(internal(what)),
          Stream.mapEffect((frame) => {
            switch (frame._tag) {
              case "output": {
                return Effect.succeed([encoder.encode(frame.data)]);
              }

              case "exit": {
                return Effect.as(Deferred.succeed(exit, frame.exitCode), []);
              }

              case "error": {
                return Effect.fail(
                  new Internal({ message: `${what}: ${frame.data}` })
                );
              }
            }
          }),
          Stream.flattenIterable,
          Stream.onExit((ended) =>
            ended._tag === "Failure"
              ? Deferred.failCause(exit, ended.cause)
              : Deferred.fail(
                  exit,
                  new Internal({ message: `${what} ended with no exit code` })
                )
          )
        );

        return { output, exitCode: Deferred.await(exit) };
      });

    const exitOf = (machine: Target, body: Api.ExecBody) =>
      Effect.scoped(
        Effect.flatMap(streamed(machine, body), ({ output, exitCode }) =>
          Effect.andThen(Stream.runDrain(output), exitCode)
        )
      );

    const staging = (
      machine: Target,
      file: string,
      user: string | undefined,
      stdin: string
    ) => {
      const command = ["sh", "-c", 'umask 077 && cat >>"$1"', "sh", file];
      const room = bodyLimit - bodyLength({ command, user, stdin: "" });

      return Effect.forEach(
        pieces(stdin, room),
        (piece) =>
          Effect.flatMap(
            exitOf(machine, { command, user, stdin: piece }),
            (code) =>
              code === 0
                ? Effect.void
                : Effect.fail(
                    new Internal({
                      message: `couldn't stage stdin for a command in ${machine.name}: cat exited ${code}`,
                    })
                  )
          ),
        { discard: true }
      );
    };

    const unstaged = (
      machine: Target,
      file: string,
      user: string | undefined
    ) =>
      exitOf(machine, { command: ["rm", "-f", file], user }).pipe(
        Effect.timeout(unstageTimeout),
        Effect.ignore({
          log: "Warn",
          message: `couldn't remove ${machine.name}'s staged stdin ${file}`,
        })
      );

    const exec = (machine: Target, command: Command) => {
      const inline: Api.ExecBody = {
        command: command.argv,
        user: command.user,
        stdin: command.stdin,
      };

      if (command.stdin === undefined || bodyLength(inline) <= bodyLimit) {
        return streamed(machine, inline);
      }

      const { stdin } = command;
      const file = stagedStdin();

      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() => unstaged(machine, file, command.user));
        yield* staging(machine, file, command.user, stdin);

        return yield* streamed(machine, {
          command: [
            "sh",
            "-c",
            'f=$1; shift; exec <"$f"; rm -f "$f"; exec "$@"',
            "sh",
            file,
            ...command.argv,
          ],
          user: command.user,
        });
      });
    };

    const capacity = Effect.gen(function* () {
      const [account, inUse, all] = yield* Effect.all(
        [api.account, api.inUse, listed],
        { concurrency: "unbounded" }
      );

      const cpus = all
        .filter((found) => stateOf(found) === "running")
        .reduce((sum, found) => sum + found.resources.cpus, 0);

      const readings: readonly Reading[] = [
        {
          resource: "runningMachines",
          used: inUse.startedMachines,
          limit: account.effectiveMaxConcurrentMachines,
        },
        {
          resource: "machines",
          used: inUse.machines,
          limit: account.effectiveMaxMachines,
        },
        { resource: "cpu", used: cpus },
        { resource: "ramMib", used: inUse.startedMemoryMb },
      ];

      return readings;
    });

    const marked = Effect.gen(function* () {
      const ours = (yield* listed).filter((found) => markedMachine(found));

      const checkpoints = yield* checkpointsOf(
        new Set(ours.map(({ id }) => id))
      );

      return ours.flatMap((found): MarkedMachine[] => {
        const instance = instanceOf(found.name);

        return instance === undefined
          ? []
          : [
              {
                instance,
                handle: found.id,
                checkpoints: checkpoints
                  .filter(({ machineId }) => machineId === found.id)
                  .map(({ id }) => id),
              },
            ];
      });
    });

    const observe = (machines: readonly Target[]) => {
      const [only] = machines;

      if (machines.length === 1 && only !== undefined) {
        return Effect.map(
          record(only.handle),
          (found): Observed => new Map([[only.name, stateOf(found)]])
        );
      }

      return Effect.map(listed, (all): Observed => {
        const byHandle = new Map(all.map((found) => [found.id, found]));

        return new Map(
          machines.map(({ name, handle }) => [
            name,
            stateOf(byHandle.get(handle)),
          ])
        );
      });
    };

    const runtime: Found = {
      traits,
      guest: "debian",
      kernel: "ownPerMachine",
      version: "v1",
      pin: undefined,
      baseImages: "lackLoginUser",
      reach: {
        _tag: "relayed",
        address: publishAddress(host),
        dial: tunnel(api, sockets),
      },
      admission: undefined,
      builds: unshared(traits.runtime),
      sizable: () => Effect.void,
      startup: Effect.void,
      find: (machine) =>
        Effect.andThen(
          told([machine]),
          Effect.mapError(
            byName(nameOf(machine.instance)),
            internal(`the search for machine ${machine.name}`)
          )
        ),
      derivedCheckpointHandle: () => undefined,
      observe: (machines) =>
        Effect.andThen(
          told(machines),
          Effect.mapError(observe(machines), internal("the machines' states"))
        ),
      capacity: (machines) =>
        Effect.andThen(
          told(machines.map(({ machine }) => machine)),
          Effect.mapError(capacity, internal("the account's capacity"))
        ),
      make: (machine, origin) =>
        Effect.gen(function* () {
          yield* told([machine]);

          const account = yield* api.account.pipe(
            Effect.catchIf(fromApi, failed(`make ${machine.name}`))
          );

          yield* planned(machine, account);

          const copy = created(
            machine,
            creation(machine, origin, account)
          ).pipe(
            Effect.catchIf(
              isGone,
              (error): Effect.Effect<never, ApiError | Missing> =>
                Effect.fail(
                  origin._tag === "checkpoint"
                    ? missingCheckpoint(traits.runtime, origin.checkpoint)
                    : error
                )
            ),
            Effect.catchIf(
              (error) => error._tag === "Refused" && oversized(error),
              (error) =>
                Effect.fail(
                  new Unsizable({
                    message: `make ${machine.name}: smol cloud makes no machine of these sizes on this account: ${error.message}`,
                  })
                )
            ),
            Effect.catchIf(fromApi, failed(`make ${machine.name}`))
          );

          const handle = yield* origin._tag === "machine"
            ? lent(origin.machine, copy)
            : copy;

          const made = targetOf(machine, handle);

          yield* toward(made, "running");

          if (origin._tag !== "image") {
            yield* toward(made, "stopped");

            const stopped = yield* Effect.mapError(
              api.machine(handle),
              internal(`the read of ${machine.name}`)
            );

            if (!holds(stopped, resourcesOf(machine))) {
              yield* resizing(made, machine);
            }

            yield* toward(made, "running");
          }

          const found = yield* Effect.mapError(
            record(handle),
            internal(`the read of ${machine.name}`)
          );

          if (found === undefined) {
            return yield* missing(traits.runtime, machine);
          }

          return { handle, sizes: sizesOf(found, machine) };
        }).pipe(bounded("smol cloud", `make ${machine.name}`)),
      start: (machine, keep) =>
        Effect.andThen(
          toward(machine, "running"),
          unkept(machine, keep).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `${error.message}, so the machine's next start or remove prunes it`
              )
            )
          )
        ).pipe(bounded("smol cloud", `start ${machine.name}`)),
      stop: (machine) =>
        Effect.mapError(
          settled(machine, "stopped"),
          (error) => new Internal({ message: error.message })
        ),
      delete: (machine, keep) =>
        toward(machine, "gone", heldByFork(machine)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              warnedHeld.delete(machine.handle);
              lenders.delete(machine.handle);
              names.delete(machine.instance);
            })
          ),
          Effect.andThen(unkept(machine, keep)),
          Effect.catchTag("HeldByFork", (held) => heldUp(machine, held)),
          bounded("smol cloud", `delete ${machine.name}`),
          Effect.mapError((error) => new Internal({ message: error.message }))
        ),
      capture: (machine) =>
        lent(
          machine,
          Effect.gen(function* () {
            const checkpoint = yield* api.capture(machine.handle).pipe(
              Effect.catch(
                (
                  error
                ): Effect.Effect<never, Capacity | Internal | WrongState> =>
                  isConflict(error)
                    ? Effect.fail(
                        new WrongState({
                          message: `capture ${machine.name}: ${error.message}`,
                          machine: machine.name,
                          state: error.code,
                        })
                      )
                    : failed(`capture ${machine.name}`)(error)
              )
            );

            if (!(yield* available(machine, checkpoint.id))) {
              yield* Effect.ignore(api.deleteCheckpoint(checkpoint.id), {
                log: "Warn",
                message: `capture ${machine.name}: couldn't delete smol cloud's failed checkpoint ${checkpoint.id}`,
              });

              return yield* new Internal({
                message: `capture ${machine.name}: smol cloud's checkpoint ${checkpoint.id} failed`,
              });
            }

            return { handle: checkpoint.id };
          })
        ).pipe(bounded("smol cloud", `capture ${machine.name}`)),
      resize: (machine, to) =>
        resizing(machine, to).pipe(
          bounded("smol cloud", `resize ${machine.name}`)
        ),
      sizes: (machine) =>
        Effect.map(
          Effect.mapError(
            api.machine(machine.handle),
            internal(`the read of ${machine.name}`)
          ),
          (found): Sizing => ({
            cpu: found.resources.cpus,
            ramMib: found.resources.memoryMb,
            diskGib: found.resources.diskGb ?? undefined,
          })
        ),
      deleteCheckpoint: (checkpoint) =>
        checkpointDeleted(checkpoint.handle).pipe(
          Effect.mapError((error) =>
            isConflict(error)
              ? new Conflict({
                  message: `smol cloud keeps checkpoint ${checkpoint.name}: ${error.detail}`,
                })
              : internal(`delete checkpoint ${checkpoint.name}`)(error)
          ),
          bounded("smol cloud", `delete checkpoint ${checkpoint.name}`)
        ),
      exec,
    };

    return yield* rented(runtime, {
      dir: `${host.stateDir}/smol-cloud`,
      marked: Effect.mapError(marked, internal("the machines this host made")),
    });
  });

export const layer = (
  settings: SmolCloudSettings,
  host: HostSettings
): Layer.Layer<
  Runtime,
  HostError | CannotStart,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
> =>
  Layer.effect(
    Runtime,
    Effect.gen(function* () {
      if (host.id.length > longestHostId) {
        return yield* new CannotStart({
          message: `a smol cloud host's ID is at most ${longestHostId} characters, as the provider caps a machine's name at ${providerNameCap}, and ${host.id} has ${host.id.length}`,
        });
      }

      const api = yield* Api.make(
        settings.api ?? defaultApi,
        yield* apiKey("smol cloud", settings.apiKeyFile)
      );

      return yield* make(
        settings,
        host,
        api,
        yield* Socket.WebSocketConstructor
      );
    }).pipe(Effect.provide(NodeSocket.layerWebSocketConstructor))
  );
