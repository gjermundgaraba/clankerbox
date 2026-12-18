import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Result, Schedule, Schema } from "effect";

import { Handle, timeoutFail } from "../../runtime.ts";
import type { Interface, Target } from "../../runtime.ts";
import type { Api, Vm } from "./api.ts";
import type { Claim, Claims } from "./claims.ts";

const uuid = Schema.is(Schema.String.check(Schema.isUUID()));

const unverified = (instance: string, id?: string) =>
  new Internal({
    message: `Boxd cannot verify a unique fork for instance ${instance}${id === undefined ? "" : ` at ${id}`}`,
  });

export const ownership = (
  api: Api,
  claims: Claims,
  bases: ReadonlySet<string>
) => {
  const matches = (claim: Claim, id: string, vm: Vm) =>
    claim.source !== null &&
    vm.owned &&
    id === vm.id &&
    id !== claim.source &&
    !bases.has(id) &&
    vm.source === claim.source &&
    vm.instance === claim.instance;

  const read = Effect.fnUntraced(function* (
    claim: Claim,
    id: string,
    listed?: Vm
  ) {
    if (!uuid(id) || (claim.vm !== undefined && claim.vm !== id)) {
      return yield* unverified(claim.instance, id);
    }

    const vm = listed ?? (yield* api.get(id));

    if (vm !== undefined && !matches(claim, id, vm)) {
      return yield* unverified(claim.instance, id);
    }

    return vm;
  });

  const bind = Effect.fnUntraced(function* (claim: Claim, id: string) {
    const vm = yield* read(claim, id);

    if (vm === undefined) {
      return yield* unverified(claim.instance, id);
    }

    yield* claims.bind(claim.instance, vm.id);

    return vm;
  });

  const locate = Effect.fnUntraced(function* (
    claim: Claim,
    listed?: readonly Vm[]
  ) {
    if (claim.source === null) {
      return undefined;
    }

    if (claim.vm !== undefined) {
      return yield* read(claim, claim.vm);
    }

    if (claim.candidate !== undefined) {
      return yield* bind(claim, claim.candidate);
    }

    const [candidate, ...others] =
      listed ??
      (yield* api.list).filter((vm) => vm.instance === claim.instance);

    if (candidate === undefined) {
      return undefined;
    }

    if (others.length > 0 || !matches(claim, candidate.id, candidate)) {
      return yield* unverified(claim.instance);
    }

    return yield* bind(claim, candidate.id);
  });

  const find: Interface["find"] = Effect.fnUntraced(function* (
    { instance },
    purpose
  ) {
    const claim = yield* claims.get(instance);

    if (claim === undefined || claim.copy !== undefined) {
      return undefined;
    }

    if (purpose === "remove" || (claim.vm !== undefined && !claim.retiring)) {
      return claim.vm === undefined ? undefined : Handle.make(claim.vm);
    }

    const found = yield* locate(claim);

    return found === undefined ? undefined : Handle.make(found.id);
  });

  const active = Effect.fnUntraced(function* ({ instance, handle }: Target) {
    const claim = yield* claims.get(instance);

    if (claim?.vm !== handle || claim.retiring || claim.copy !== undefined) {
      return yield* new Internal({
        message: `Boxd machine instance ${instance} does not own ${handle}`,
      });
    }

    return claim;
  });

  const machine = Effect.fnUntraced(function* (target: Target) {
    const claim = yield* active(target);
    const vm = yield* read(claim, target.handle);

    if (vm === undefined) {
      return yield* new Internal({
        message: `Boxd holds no machine ${target.name}`,
      });
    }

    return vm;
  });

  const fork = Effect.fnUntraced(function* (source: string, instance: string) {
    yield* claims.reserve(instance, source);
    const result = yield* Effect.result(api.fork(source, instance));

    const claim = yield* Result.isFailure(result)
      ? claims.get(instance)
      : claims.reported(instance, result.success);

    if (claim === undefined || claim.retiring) {
      return yield* unverified(instance);
    }

    if (Result.isFailure(result)) {
      const found = yield* locate(claim);

      if (found === undefined) {
        return yield* result.failure;
      }

      return found;
    }

    return yield* bind(claim, result.success);
  });

  const destroy = Effect.fnUntraced(function* (vm: Vm) {
    const removed = yield* Effect.result(api.remove(vm.id));

    if (Result.isFailure(removed)) {
      if ((yield* api.get(vm.id)) !== undefined) {
        return yield* removed.failure;
      }

      return;
    }

    yield* api.get(vm.id).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        until: (held) => held === undefined,
      }),
      timeoutFail(
        "1 minute",
        () =>
          new Internal({ message: `Boxd didn't confirm deletion of ${vm.id}` })
      )
    );
  });

  const remove = Effect.fnUntraced(function* (
    claim: Claim | undefined,
    listed?: readonly Vm[]
  ) {
    if (claim?.retiring !== true) {
      return;
    }

    const vm = yield* locate(claim, listed);

    if (vm !== undefined) {
      yield* destroy(vm);
    }
  });

  const retire: Interface["delete"] = ({ instance, handle }) =>
    Effect.flatMap(claims.retire(instance, handle), remove);

  const sweep = Effect.gen(function* () {
    const inventory = Map.groupBy(yield* api.list, (vm) => vm.instance);

    yield* Effect.forEach(
      inventory,
      ([instance, listed]) =>
        Effect.gen(function* () {
          if (instance === undefined) {
            return;
          }

          yield* remove(yield* claims.get(instance), listed);
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`Boxd cleanup of ${instance}: ${error.message}`)
          )
        ),
      { concurrency: 4, discard: true }
    );
  }).pipe(
    Effect.catch((error) => Effect.logWarning(`Boxd cleanup: ${error.message}`))
  );

  return { read, active, machine, find, fork, retire, remove, sweep };
};
