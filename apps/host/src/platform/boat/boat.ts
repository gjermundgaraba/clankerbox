import { formatSizes } from "@clankerbox/host-contract/traits";
import {
  Capacity,
  GuestUnavailable,
  Internal,
  Missing,
  Unsizable,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import {
  Array as Arr,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schedule,
  Schema,
} from "effect";
import type { FileSystem, Scope } from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import { observation } from "../../observation.ts";
import {
  CannotStart,
  Handle,
  missing,
  notRunning,
  Runtime,
  targetOf,
} from "../../runtime.ts";
import type {
  Identity,
  Interface,
  MachineState,
  Target,
} from "../../runtime.ts";
import type { HostSettings } from "../../settings.ts";
import * as Api from "./api.ts";
import type { Held, Sandbox, SshKey } from "./api.ts";
import * as Claims from "./claims.ts";
import {
  noRoom,
  KeyedApiUrl,
  apiKey,
  bounded,
  triesAfterLoss,
  untilRest,
} from "./http.ts";
import type { ApiError } from "./http.ts";
import { snapshots, destination } from "./snapshots.ts";
import * as Ssh from "./ssh.ts";
import type { Pin } from "./ssh.ts";
import { rented } from "./tombstones.ts";
import type { Found, MarkedMachine } from "./tombstones.ts";
import { sizesOf, traits, typeOf } from "./traits.ts";

export const BoatSettings = Schema.Struct({
  apiKeyFile: Schema.String,
  api: Schema.optionalKey(KeyedApiUrl),
  environment: Schema.optionalKey(Schema.NonEmptyString),
});

export type BoatSettings = typeof BoatSettings.Type;

const defaultApi = "https://boat.dev/api/v1";

const hostLabel = "cbx-host";

export const instanceLabel = "cbx-instance";

const snapshotPrefix = "cbx-";

const denied = () =>
  new Internal({ message: "Boat could not confirm guest isolation" });

type Rested = Exclude<Held, "moving">;

const rests = (held: Held): held is Rested => held !== "moving";

const readAs: Readonly<Record<Held, MachineState>> = {
  running: "running",
  stopped: "stopped",
  expired: "missing",
  error: "stopped",
  moving: "unknown",
  cancelled: "missing",
  gone: "missing",
};

type Goal = "running" | "stopped" | "gone";

const ends = {
  running: ["running", "expired", "error", "cancelled", "gone"],
  stopped: ["stopped", "expired", "error", "cancelled", "gone"],
  gone: ["cancelled", "gone"],
} as const satisfies Readonly<Record<Goal, readonly Held[]>>;

type End<G extends Goal> = (typeof ends)[G][number];

const endsAt =
  <G extends Goal>(goal: G) =>
  (held: Held): held is End<G> =>
    ends[goal].some((end: Held) => end === held);

interface Restoring {
  readonly held: Held;
  readonly hydrated: boolean;
}

const restoringOf = (sandbox: Sandbox | undefined): Restoring => ({
  held: Api.heldOf(sandbox),
  hydrated: sandbox?.hydrated !== false,
});

const hydrating = (found: Restoring) =>
  found.held === "running" && !found.hydrated;

// https://github.com/gjermundgaraba/clankerbox/commit/76595efc5f688dac1970a2549c8fbe5a99e6d5fe
const restored = (
  found: Restoring
): found is Restoring & { readonly held: End<"running"> } =>
  endsAt("running")(found.held) && !hydrating(found);

const unavailable = () => new GuestUnavailable({ reason: "transport" });

const dropped = (machine: Pick<Target, "name">) =>
  new Missing({
    message: `boat dropped machine ${machine.name}'s disk after its long stop; delete it`,
    machine: machine.name,
  });

const pollEvery = Duration.millis(500);

const listedWithin = Duration.seconds(5);

const internal =
  (what: string) =>
  (error: ApiError): Internal =>
    new Internal({
      message: `boat ${what}: ${error.message}`,
    });

const failure =
  (what: string) =>
  (error: ApiError): Internal | Capacity =>
    error._tag === "Refused" && noRoom.has(error.code)
      ? new Capacity({
          message: `boat refused ${what}: ${error.message}`,
        })
      : internal(what)(error);

const checkGuest = (sandbox: Sandbox | undefined, requested?: Api.BoatType) =>
  sandbox !== undefined && Api.restricted(sandbox)
    ? Effect.fail(denied())
    : Api.checkType(sandbox, requested).pipe(
        Effect.mapError(internal("couldn't confirm the allocation"))
      );

const reading = (
  resource: string,
  window: { readonly limit: number; readonly used: number } | null | undefined
) =>
  window === undefined || window === null
    ? []
    : [{ resource, used: window.used, limit: window.limit }];

const bracketed = /^\[(?<host>[^\]]+)\]$/u;

export const endpointOf = (
  answer: SshKey
): { readonly host: string; readonly port: number } | undefined => {
  const endpoint = answer.sshEndpoint ?? "";

  if (endpoint === "") {
    const ip = answer.machineIp ?? "";

    return ip === "" ? undefined : { host: ip, port: 22 };
  }

  const at = endpoint.lastIndexOf(":");
  const named = endpoint.slice(0, at);

  const host =
    bracketed.exec(named)?.groups?.["host"] ??
    (named.includes(":") ? "" : named);

  const port = Number(endpoint.slice(at + 1));

  return host !== "" && Number.isInteger(port) && port > 0 && port < 65_536
    ? { host, port }
    : undefined;
};

export const make = (
  settings: BoatSettings,
  host: Pick<HostSettings, "id" | "stateDir">
): Effect.Effect<
  Interface,
  HostError | CannotStart,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Scope.Scope
> =>
  Effect.gen(function* () {
    const api = yield* Api.make(
      settings.api ?? defaultApi,
      yield* apiKey(settings.apiKeyFile),
      settings.environment
    );

    const limits = yield* api.limits.pipe(
      Effect.mapError(internal("couldn't read the account's limits"))
    );

    const offered = (limits.machineTypes ?? []).flatMap(({ type, available }) =>
      available && Api.isType(type) ? [type] : []
    );

    if (!Arr.isReadonlyArrayNonEmpty(offered)) {
      return yield* new CannotStart({
        message:
          "boat's GET /limits offers this account no machine type it can start",
      });
    }

    const channel = yield* Ssh.make(host.stateDir);
    const claims = yield* Claims.make(`${host.stateDir}/boat`, host.id);
    const saved = snapshots(api, claims);
    const pins = new Map<string, Pin>();
    const mark = { [hostLabel]: host.id };

    const read = (machine: Target) =>
      api
        .sandbox(machine.handle)
        .pipe(
          Effect.mapError(internal(`couldn't read machine ${machine.name}`))
        );

    const guestRead = (machine: Target, requested?: Api.BoatType) =>
      Effect.tap(read(machine), (sandbox) => checkGuest(sandbox, requested));

    const rested = (machine: Target) =>
      untilRest(Effect.map(guestRead(machine), Api.heldOf), rests, pollEvery);

    const seenAs = (machine: Target, sandbox: Sandbox | undefined) => {
      const power = readAs[Api.heldOf(sandbox)];

      const state =
        power === "running" && sandbox !== undefined && Api.restricted(sandbox)
          ? "restricted"
          : power;

      if (state !== "running" || sandbox?.hydrated === false) {
        pins.delete(machine.handle);
      }

      return state;
    };

    const authorize = (machine: Target, requested?: Api.BoatType) =>
      Effect.gen(function* () {
        const answer = yield* api
          .sshKey(machine.handle, channel.publicKey, requested)
          .pipe(
            Effect.mapError((error) =>
              error._tag === "Unreadable" && error.reason === "sizeMismatch"
                ? internal(`make ${machine.name}`)(error)
                : unavailable()
            )
          );

        const endpoint = endpointOf(answer);

        if (endpoint === undefined) {
          return yield* unavailable();
        }

        const pin = { ...endpoint, hostKey: answer.hostKey };
        pins.set(machine.handle, pin);

        return pin;
      });

    const ready = (machine: Target, requested?: Api.BoatType) =>
      Effect.gen(function* () {
        const what = requested === undefined ? "start" : "make";

        const { held } = yield* untilRest(
          Effect.map(guestRead(machine, requested), restoringOf),
          restored,
          pollEvery
        );

        switch (held) {
          case "running": {
            yield* authorize(machine, requested);

            return;
          }

          case "expired": {
            return yield* dropped(machine);
          }

          case "error": {
            return yield* new Internal({
              message: `boat's ${what} of machine ${machine.name} ended in error`,
            });
          }

          case "cancelled": {
            return yield* what === "make"
              ? new Capacity({
                  message: `boat found machine ${machine.name} no machine to run on, and removed it`,
                })
              : missing(traits.runtime, machine);
          }

          case "gone": {
            return yield* missing(traits.runtime, machine);
          }
        }
      });

    const pinRunning = (machine: Target, reuse = false) =>
      Effect.gen(function* () {
        if (!reuse) {
          pins.delete(machine.handle);
        }

        const { held } = yield* untilRest(
          Effect.map(guestRead(machine), restoringOf),
          (found) => !hydrating(found),
          pollEvery
        );

        const state = readAs[held];

        if (state === "missing") {
          return yield* missing(traits.runtime, machine);
        }

        if (state !== "running") {
          return yield* notRunning(machine, state);
        }

        return pins.get(machine.handle) ?? (yield* authorize(machine));
      });

    const pinForExec = (machine: Target, reuse: boolean) =>
      pinRunning(machine, reuse).pipe(
        Effect.mapError(
          () => new Internal({ message: "Boat's SSH connection failed" })
        )
      );

    const stopped = (machine: Target, purpose?: "resize") =>
      Effect.gen(function* () {
        yield* api.stop(machine.handle).pipe(
          Effect.catchTag("Refused", (error) =>
            error.status === 404 ? Effect.void : Effect.fail(error)
          ),
          Effect.mapError(internal(`couldn't stop ${machine.name}`))
        );

        yield* untilRest(
          Effect.map(
            purpose === "resize" ? guestRead(machine) : read(machine),
            Api.heldOf
          ),
          endsAt("stopped"),
          pollEvery
        );
      });

    const typeFor = (sizes: Parameters<typeof typeOf>[1], name: string) => {
      const type = typeOf(offered, sizes);

      return type === undefined
        ? Effect.fail(
            new Unsizable({
              message: `boat's plan gives the types ${offered.join(", ")}, and ${name} was asked ${formatSizes(sizes)}, which is none of them`,
            })
          )
        : Effect.succeed(type);
    };

    const labelsOf = (machine: Identity) => ({
      ...mark,
      [instanceLabel]: machine.instance,
    });

    const requireStopped = (source: Target) =>
      Effect.flatMap(
        rested(source),
        (held): Effect.Effect<void, Missing | WrongState> => {
          switch (held) {
            case "stopped": {
              return Effect.void;
            }

            case "expired": {
              return Effect.fail(dropped(source));
            }

            case "cancelled":
            case "gone": {
              return Effect.fail(missing(traits.runtime, source));
            }

            case "running":
            case "error": {
              return Effect.fail(
                new WrongState({
                  message: `boat holds ${source.name} in ${held}, and publishes only a stopped builder`,
                  machine: source.name,
                  state: held,
                })
              );
            }
          }
        }
      );

    const searched = (machine: Identity, purpose?: "guest" | "remove") =>
      Effect.map(api.sandboxes(labelsOf(machine)), (found) =>
        found.find(
          (sandbox) =>
            (purpose === "guest" && Api.restricted(sandbox)) ||
            Api.heldOf(sandbox) !== "cancelled"
        )
      );

    const markedMachines = Effect.map(api.sandboxes(mark), (sandboxes) =>
      sandboxes.flatMap((sandbox): MarkedMachine[] => {
        const instance = sandbox.labels?.[instanceLabel];

        return instance === undefined || sandbox.labels?.[hostLabel] !== host.id
          ? []
          : [{ instance, handle: Handle.make(sandbox.id) }];
      })
    ).pipe(Effect.mapError(internal("couldn't list what this host marked")));

    const listed = (machine: Identity) =>
      searched(machine, "guest").pipe(
        Effect.repeat({
          until: (found) => found !== undefined,
          schedule: Schedule.spaced(pollEvery),
        }),
        Effect.timeoutOption(listedWithin),
        Effect.map(Option.getOrUndefined)
      );

    const landed = (
      machine: Identity,
      sent: Effect.Effect<Sandbox, ApiError>
    ) =>
      Effect.gen(function* () {
        const what = `make ${machine.name}`;

        for (let attempt = 1; ; attempt += 1) {
          const answer = yield* Effect.result(sent);

          if (Result.isSuccess(answer)) {
            return answer.success;
          }

          const error = answer.failure;

          const inProgress =
            error._tag === "Refused" &&
            error.code === "idempotency_in_progress";

          if (attempt === 1 && error._tag !== "Unanswered" && !inProgress) {
            return yield* failure(what)(error);
          }

          const found = yield* listed(machine).pipe(
            Effect.mapError(internal(what))
          );

          if (found !== undefined) {
            return found;
          }

          if (error._tag !== "Unanswered" || attempt === triesAfterLoss) {
            return yield* internal(what)(error);
          }
        }
      });

    const retyped = (
      machine: Target,
      type: Api.BoatType
    ): Effect.Effect<void, Internal | Unsizable> =>
      Effect.gen(function* () {
        const untaken: string[] = [];
        let resume: "none" | "uncertain" | "accepted" | "restricted" = "none";

        while (true) {
          const sandbox = yield* read(machine);
          const held = Api.heldOf(sandbox);

          const now = Api.sandboxType(sandbox) ?? "unknown";

          if (sandbox !== undefined && Api.restricted(sandbox)) {
            if (resume === "none") {
              return yield* denied();
            }

            resume = "restricted";
          }

          if (resume === "restricted" && held !== "moving") {
            if (held === "running") {
              yield* stopped(machine);
            }

            return yield* denied();
          }

          if (
            resume === "accepted" &&
            (held === "running" || held === "stopped") &&
            now !== type
          ) {
            if (held === "running") {
              yield* stopped(machine);
            }

            return yield* new Internal({
              message: `boat took the resize of ${machine.name} to ${type}, and resumed it at ${now}, so the host stopped it again`,
            });
          }

          switch (held) {
            case "gone":
            case "cancelled": {
              return yield* new Internal({
                message: `boat holds no machine ${machine.name} to resize`,
              });
            }

            case "error": {
              return yield* new Internal({
                message: `boat holds ${machine.name} in error, which it resizes from no snapshot: a start may recover it, or delete it`,
              });
            }

            case "expired": {
              return yield* new Internal({
                message: dropped(machine).message,
              });
            }

            case "moving": {
              yield* Effect.sleep(pollEvery);
              break;
            }

            case "running": {
              yield* stopped(machine, "resize");
              break;
            }

            case "stopped": {
              if (now === type) {
                return;
              }

              if (untaken.length === triesAfterLoss) {
                return yield* new Internal({
                  message: `boat took none of ${triesAfterLoss} resizes of ${machine.name} to ${type}, and holds it at ${now}: ${untaken.join("; ")}`,
                });
              }

              pins.delete(machine.handle);

              const answer = yield* api.resume(machine.handle, type).pipe(
                Effect.catchTags({
                  Unanswered: () =>
                    Effect.succeed({ reason: "its answer was lost" }),
                  Refused: (error) =>
                    error.code === "sandbox_running_stop_first"
                      ? Effect.succeed({ reason: "sandbox_running_stop_first" })
                      : Effect.fail(error),
                }),
                Effect.mapError(internal(`couldn't resize ${machine.name}`))
              );

              if ("reason" in answer) {
                resume = "uncertain";
                untaken.push(answer.reason);
                yield* Effect.sleep(pollEvery);
              } else {
                resume = answer.restricted ? "restricted" : "accepted";
              }

              break;
            }
          }
        }
      });

    const capacity = api.limits.pipe(
      Effect.map((now) => [
        {
          resource: "activeSandboxes",
          used: now.activeSandboxes,
          limit: now.maxActiveSandboxes,
        },
        ...reading("startsPerMinute", now.starts?.minute),
        ...reading("startsPerHour", now.starts?.hour),
        ...reading("startsPerDay", now.starts?.day),
      ]),
      Effect.mapError(internal("couldn't read the account's limits"))
    );

    const find: Interface["find"] = (machine, purpose) =>
      searched(machine, purpose).pipe(
        Effect.mapError(internal(`couldn't search for ${machine.name}`)),
        Effect.tap((sandbox) =>
          purpose === "guest" ? checkGuest(sandbox) : Effect.void
        ),
        Effect.map((sandbox) =>
          sandbox === undefined ? undefined : Handle.make(sandbox.id)
        )
      );

    const batch = observation(4);

    const byId = (machine: Target) =>
      Effect.map(read(machine), (sandbox) => seenAs(machine, sandbox));

    const discover = Effect.fnUntraced(function* (machine: Identity) {
      const handle = yield* find(machine);

      return handle === undefined
        ? "missing"
        : yield* byId(targetOf(machine, handle));
    });

    const runtime: Found = {
      traits,
      version: "api v1",
      checkSize: (sizes) =>
        typeOf(offered, sizes) === undefined
          ? new Unsizable({
              message: `Boat offers ${offered.map((type) => formatSizes(sizesOf(type))).join("; ")}, not ${formatSizes(sizes)}`,
            })
          : undefined,
      admission: undefined,
      find,
      derivedCopyHandle: destination,
      checkCopy: Effect.fn("Boat.checkCopy")(function* (copy) {
        yield* saved.copySource(copy);
        const full = (yield* capacity).find(({ used, limit }) => used >= limit);

        if (full !== undefined) {
          return yield* new Capacity({
            message: `Boat has reached the account limit for ${full.resource} (${full.limit}); free capacity or wait for the limit to reset`,
          });
        }
      }),
      guestState: (machine) =>
        Effect.map(guestRead(machine), (sandbox) => seenAs(machine, sandbox)),
      observe: (machines) =>
        batch(({ seen, each, shared }) => {
          const [known, unresolved] = Arr.partition(machines, (machine) =>
            machine.handle === undefined
              ? Result.fail(machine)
              : Result.succeed(targetOf(machine, machine.handle))
          );

          const identified = Effect.gen(function* () {
            if (known.length < 2) {
              return yield* each(known, byId);
            }

            const sandboxes = yield* api
              .sandboxes(mark)
              .pipe(
                Effect.mapError(internal("couldn't list this host's machines")),
                shared
              );

            const listedById = new Map(
              sandboxes.map((sandbox) => [sandbox.id, sandbox])
            );

            const skipped: Target[] = [];

            for (const machine of known) {
              const sandbox = listedById.get(machine.handle);

              if (sandbox === undefined) {
                skipped.push(machine);
              } else {
                seen.set(machine.name, seenAs(machine, sandbox));
              }
            }

            yield* each(skipped, byId);
          });

          return Effect.all([identified, each(unresolved, discover)], {
            concurrency: 2,
            discard: true,
          });
        }),
      capacity: () => capacity,
      make: (machine, origin) =>
        Effect.gen(function* () {
          const type = yield* typeFor(machine, machine.name);
          const labels = labelsOf(machine);

          const key = `${snapshotPrefix}${host.id}-${machine.instance}`;

          const sent = api.create(
            {
              type,
              labels,
              name: machine.name,
              from: yield* saved.source(origin),
            },
            key
          );

          const sandbox = yield* landed(machine, sent);

          yield* checkGuest(sandbox, type);

          if (
            sandbox.labels !== undefined &&
            (sandbox.labels[hostLabel] !== host.id ||
              sandbox.labels[instanceLabel] !== machine.instance)
          ) {
            return yield* new Internal({
              message: "Boat returned another sandbox",
            });
          }

          const handle = Handle.make(sandbox.id);
          pins.delete(handle);
          yield* ready({ ...machine, handle }, type);

          return { handle, sizes: sizesOf(type) };
        }).pipe(bounded(`make ${machine.name}`)),
      start: (machine) =>
        Effect.gen(function* () {
          pins.delete(machine.handle);

          for (let attempt = 1; ; attempt += 1) {
            const answer = yield* Effect.result(api.resume(machine.handle));

            if (Result.isSuccess(answer)) {
              if (answer.success.restricted) {
                return yield* denied();
              }

              yield* Effect.logInfo(
                `start ${machine.name}: boat ${answer.success.kind === "kept" ? "gave back the machine it kept" : "started a machine"}`
              );
              break;
            }

            const error = answer.failure;

            if (error._tag === "Refused" && error.status === 404) {
              return yield* missing(traits.runtime, machine);
            }

            if (
              error._tag === "Refused" &&
              error.code === "snapshot_data_expired"
            ) {
              return yield* dropped(machine);
            }

            const stopFirst =
              error._tag === "Refused" &&
              error.code === "sandbox_running_stop_first";

            if (error._tag !== "Unanswered" && !stopFirst) {
              return yield* failure(`start ${machine.name}`)(error);
            }

            const held = yield* rested(machine);

            if (held === "running") {
              break;
            }

            if (readAs[held] === "missing") {
              return yield* held === "expired"
                ? dropped(machine)
                : missing(traits.runtime, machine);
            }

            if (stopFirst) {
              return yield* internal(`start ${machine.name}`)(error);
            }

            if (attempt === triesAfterLoss) {
              return yield* new Internal({
                message: `boat answered none of ${triesAfterLoss} starts of ${machine.name}, and holds it ${held}`,
              });
            }
          }

          yield* ready(machine);
        }).pipe(bounded(`start ${machine.name}`)),
      prepareRunning: (machine) =>
        pinRunning(machine).pipe(
          Effect.asVoid,
          bounded(`prepare ${machine.name}`)
        ),
      stop: (machine, purpose) =>
        bounded(`stop ${machine.name}`)(stopped(machine, purpose)),
      delete: (machine) =>
        Effect.gen(function* () {
          yield* api
            .remove(machine.handle)
            .pipe(Effect.mapError(internal(`couldn't delete ${machine.name}`)));
          yield* untilRest(
            Effect.map(read(machine), Api.heldOf),
            endsAt("gone"),
            pollEvery
          );
        }).pipe(
          bounded(`delete ${machine.name}`),
          Effect.andThen(Effect.sync(() => pins.delete(machine.handle)))
        ),
      publish: (machine, copy) =>
        Effect.andThen(requireStopped(machine), saved.save(machine, copy)),
      resize: (machine, to) =>
        Effect.gen(function* () {
          const type = yield* typeFor(to, machine.name);

          yield* retyped(machine, type);
        }).pipe(bounded(`resize ${machine.name}`)),
      sizes: Effect.fnUntraced(function* (machine) {
        const sandbox = yield* read(machine);
        const type = Api.sandboxType(sandbox);

        if (sandbox !== undefined && Api.restricted(sandbox)) {
          return {
            ...(type === undefined ? {} : sizesOf(type)),
            restriction: denied(),
          };
        }

        if (type === undefined) {
          return yield* new Internal({
            message: `boat answered no machine type clankerbox knows for ${machine.name}`,
          });
        }

        return sizesOf(type);
      }),
      deleteCopy: saved.remove,
      exec: (machine, command) =>
        channel.exec(
          machine.handle,
          {
            last: pinForExec(machine, true),
            fresh: pinForExec(machine, false),
          },
          command
        ),
    };

    return yield* rented(runtime, {
      claims,
      marked: markedMachines,
    });
  });

export const layer = (
  settings: BoatSettings,
  host: Pick<HostSettings, "id" | "stateDir">
): Layer.Layer<
  Runtime,
  HostError | CannotStart,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
> => Layer.effect(Runtime, make(settings, host));
