import { formatSizes, sizeRefusal } from "@clankerbox/host-contract/traits";
import {
  Capacity,
  GuestUnavailable,
  Internal,
  RuntimeName,
  Unsizable,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  Context,
  Duration,
  Effect,
  Layer,
  RcMap,
  Schedule,
  Semaphore,
} from "effect";

import {
  Handle,
  Runtime,
  missingCopy,
  notRunning,
  timeoutFail,
} from "../../runtime.ts";
import type {
  Identity,
  Interface,
  MachineState,
  Origin,
  Sized,
  Sizes,
  Target,
} from "../../runtime.ts";
import type { HostSettings } from "../../settings.ts";
import * as Api from "./api.ts";
import * as Claims from "./claims.ts";
import * as Exec from "./exec.ts";
import { ownership } from "./ownership.ts";

export const BoxdSettings = Api.Settings;

type Host = Pick<HostSettings, "id" | "stateDir" | "bases">;

export const SweepEvery = Context.Reference<Duration.Duration>(
  "@clankerbox/host/platform/boxd/SweepEvery",
  { defaultValue: () => Duration.seconds(30) }
);

const traits = {
  runtime: RuntimeName.make("boxd"),
  platform: "linux",
} as const;

const checkSize = (sizes: Sizes) =>
  [1, 2, 4, 8].includes(sizes.cpu) &&
  sizes.memoryMiB === sizes.cpu * 4096 &&
  sizes.diskGiB === 100
    ? undefined
    : new Unsizable({
        message: `Boxd offers 1, 2, 4 or 8 CPUs with 4096 MiB per CPU and 100 GiB of disk, not ${formatSizes(sizes)}`,
      });

const sizesOf = ({ cpu, memoryMiB, diskGiB }: Sizes): Sizes => ({
  cpu,
  memoryMiB,
  diskGiB,
});

const verifySize = (given: Sizes, expected: Sizes) =>
  given.cpu === expected.cpu &&
  given.memoryMiB === expected.memoryMiB &&
  given.diskGiB === expected.diskGiB
    ? Effect.void
    : Effect.fail(
        new Internal({
          message: `Boxd reported ${formatSizes(given)}, expected ${formatSizes(expected)}`,
        })
      );

const protectedVm = (vm: Api.Vm) =>
  vm.owned && vm.private && vm.timersOff
    ? Effect.void
    : Effect.fail(
        new Internal({
          message: `Cannot verify Boxd ownership, isolation and disabled timers on ${vm.id}`,
        })
      );

const destination = ({ instance }: Identity) => Handle.make(`cbx-${instance}`);

const checkHandle = (copy: Target) =>
  copy.handle === destination(copy)
    ? Effect.void
    : Effect.fail(
        new Internal({ message: `Wrong Boxd handle for copy ${copy.name}` })
      );

const poll = Schedule.spaced("500 millis");

const sealBuilder = {
  argv: [
    "/bin/sh",
    "-ec",
    `root=$CLANKERBOX_ROOT
rm -f "$root/etc/machine-id" "$root/var/lib/dbus/machine-id"
: > "$root/etc/machine-id"
mkdir -p "$root/var/lib/dbus"
ln -s ../../../etc/machine-id "$root/var/lib/dbus/machine-id"`,
  ],
} as const;

export const make = Effect.fnUntraced(function* (api: Api.Api, host: Host) {
  const bases = new Set(host.bases.values());

  const claims = yield* Claims.make(
    `${host.stateDir}/boxd`,
    host.id,
    api.account
  );

  const held = ownership(api, claims, bases);

  yield* Effect.forkScoped(
    Effect.repeat(held.sweep, Schedule.spaced(yield* SweepEvery))
  );

  const locks = yield* RcMap.make({
    lookup: (_instance: string) => Semaphore.make(1),
  });

  const exclusive = <A, E>(
    { instance }: Identity,
    effect: Effect.Effect<A, E>
  ) =>
    Effect.scoped(
      Effect.flatMap(RcMap.get(locks, instance), (lock) =>
        lock.withPermits(1)(effect)
      )
    );

  const room = Effect.gen(function* () {
    const { limit, used } = yield* api.quota;

    if (used >= limit) {
      return yield* new Capacity({
        message: `Boxd has reached its ${limit} machine limit`,
      });
    }
  });

  const fromCopy = Effect.fnUntraced(function* (copy: Sized) {
    yield* checkHandle(copy);
    const claim = yield* claims.copied(copy.instance);

    if (claim?.vm === undefined || claim.retiring) {
      return yield* missingCopy(traits.runtime, copy);
    }

    yield* api.check(claim.vm);
    const vm = yield* held.read(claim, claim.vm);

    if (
      vm === undefined ||
      (yield* claims.copied(copy.instance))?.retiring !== false
    ) {
      return yield* missingCopy(traits.runtime, copy);
    }

    yield* verifySize(vm, copy);

    return vm;
  });

  const source = Effect.fnUntraced(function* (origin: Origin) {
    if (origin._tag === "copy") {
      return yield* fromCopy(origin.copy);
    }

    if (!bases.has(origin.image)) {
      return yield* new Internal({ message: "Unknown Boxd base" });
    }

    yield* api.check(origin.image);
    const vm = yield* api.get(origin.image);

    if (vm?.id !== origin.image) {
      return yield* new Internal({
        message: `Boxd could not confirm base ${origin.image}`,
      });
    }

    return vm;
  });

  const stoppedSource = Effect.fnUntraced(function* (origin: Origin) {
    const vm = yield* source(origin);
    yield* protectedVm(vm);

    if (vm.state !== "stopped" || checkSize(vm) !== undefined) {
      return yield* new Internal({
        message: `Boxd source ${vm.id} must be stopped and have a supported size`,
      });
    }

    return vm;
  });

  const checked = Effect.fnUntraced(function* (machine: Target) {
    const vm = yield* held.machine(machine);
    yield* protectedVm(vm);
    yield* api.check(vm.id);
    yield* held.active(machine);

    return vm;
  });

  const running = Effect.fnUntraced(function* (machine: Target) {
    const vm = yield* checked(machine);

    if (vm.state !== "running") {
      return yield* new Internal({
        message: `Boxd machine ${machine.name} is not running`,
      });
    }
  });

  const waitFor = (machine: Target, state: "running" | "stopped") =>
    held.machine(machine).pipe(
      Effect.repeat({ until: (vm) => vm.state === state, schedule: poll }),
      timeoutFail(
        "1 minute",
        () =>
          new Internal({
            message: `Boxd did not confirm ${machine.name} was ${state}`,
          })
      )
    );

  const guestReady = Effect.fnUntraced(function* (vm: Api.Vm, expected: Sizes) {
    yield* verifySize(vm, expected);
    yield* Exec.ready(api.open, vm.id).pipe(
      Effect.retry(poll),
      timeoutFail(
        "1 minute",
        () => new GuestUnavailable({ reason: "not-ready" })
      )
    );
  });

  const ready = Effect.fnUntraced(function* (machine: Target, expected: Sizes) {
    const vm = yield* waitFor(machine, "running");
    yield* protectedVm(vm);
    yield* api.check(vm.id);
    yield* guestReady(vm, expected);
  });

  const start = Effect.fnUntraced(function* (
    machine: Target,
    expected?: Sizes
  ) {
    const vm = yield* checked(machine);

    if (vm.state === "stopped") {
      yield* api.start(vm.id);
    } else if (vm.state !== "running") {
      return yield* new Internal({
        message: `Boxd cannot start ${machine.name} from this state`,
      });
    }

    yield* ready(machine, expected ?? vm);
  });

  const prepareRunning = Effect.fnUntraced(function* (machine: Sized) {
    const vm = yield* checked(machine);

    if (vm.state !== "running") {
      return yield* notRunning(machine, vm.state);
    }

    yield* guestReady(vm, machine);
  });

  const stop = Effect.fnUntraced(function* (machine: Target) {
    const vm = yield* held.machine(machine);

    if (vm.state !== "stopped") {
      yield* api.stop(vm.id);
      yield* waitFor(machine, "stopped");
    }
  });

  const resize = Effect.fnUntraced(function* (machine: Target, to: Sizes) {
    const vm = yield* held.machine(machine);
    const refusal = checkSize(to) ?? sizeRefusal(traits, machine.name, vm, to);

    if (refusal !== undefined) {
      return yield* refusal;
    }

    if (vm.state !== "stopped") {
      return yield* new Internal({
        message: "Boxd resizes stopped machines only",
      });
    }

    if (vm.cpu !== to.cpu) {
      yield* api.resize(vm.id, sizesOf(to));
    }

    yield* verifySize(yield* waitFor(machine, "stopped"), to);
  });

  const fork = Effect.fnUntraced(function* (
    machine: Identity & Sizes,
    origin: Origin
  ) {
    const { instance, name } = machine;

    if ((yield* claims.get(instance)) !== undefined) {
      return yield* new Internal({
        message: `Boxd already reserved instance ${instance}`,
      });
    }

    yield* room;
    const parent = yield* stoppedSource(origin);

    const refusal =
      checkSize(machine) ?? sizeRefusal(traits, name, parent, machine);

    if (refusal !== undefined) {
      return yield* refusal;
    }

    const vm = yield* held.fork(parent.id, instance);
    const handle = Handle.make(vm.id);
    const target = { instance, name, handle };

    yield* held.active(target);
    yield* api.disableHibernate(vm.id);
    yield* ready(target, parent);

    if (parent.cpu !== machine.cpu) {
      yield* stop(target);
      yield* resize(target, machine);
      yield* start(target, machine);
    }

    return { handle, sizes: sizesOf(machine) };
  });

  const publish = Effect.fnUntraced(function* (
    machine: Target,
    copy: Identity
  ) {
    const vm = yield* checked(machine);

    if (vm.state !== "stopped") {
      return yield* new WrongState({
        message: "Boxd publishes a stopped builder only",
        machine: machine.name,
        state: vm.state,
      });
    }

    yield* claims.publish(machine.instance, vm.id, copy.instance);

    return destination(copy);
  });

  const observed = Effect.fnUntraced(function* (
    machine: Target,
    listed?: Api.Vm
  ): Effect.fn.Return<MachineState, Internal> {
    const claim = yield* claims.get(machine.instance);

    if (claim?.vm !== machine.handle) {
      return "unknown";
    }

    const vm = yield* held.read(claim, machine.handle, listed);

    if (vm === undefined) {
      return "missing";
    }

    if (vm.state === "stopped") {
      return "stopped";
    }

    return vm.state === "running" && claim.copy === undefined && !claim.retiring
      ? "running"
      : "unknown";
  });

  const runtime: Interface = {
    traits,
    version: "gRPC",
    sealBuilder,
    admission: undefined,
    checkSize,
    checkCopy: (copy) =>
      Effect.andThen(stoppedSource({ _tag: "copy", copy }), room),
    derivedCopyHandle: destination,
    capacity: () =>
      Effect.map(api.quota, (quota) => [{ resource: "machines", ...quota }]),
    make: (machine, origin) => exclusive(machine, fork(machine, origin)),
    start: (machine) => exclusive(machine, start(machine)),
    prepareRunning: (machine) => exclusive(machine, prepareRunning(machine)),
    stop: (machine) => exclusive(machine, stop(machine)),
    resize: (machine, to) => exclusive(machine, resize(machine, to)),
    sizes: (machine) => Effect.map(held.machine(machine), sizesOf),
    find: held.find,
    observe: (machines) =>
      Effect.gen(function* () {
        const inventory =
          machines.length > 1
            ? new Map((yield* api.list).map((vm) => [vm.id, vm]))
            : undefined;

        return yield* Effect.map(
          Effect.forEach(
            machines,
            (machine) =>
              observed(machine, inventory?.get(machine.handle)).pipe(
                Effect.orElseSucceed(() => "unknown" as const),
                Effect.map((state) => [machine.name, state] as const)
              ),
            { concurrency: 4 }
          ),
          (entries) => new Map(entries)
        );
      }),
    publish: (machine, copy) => exclusive(machine, publish(machine, copy)),
    delete: held.retire,
    deleteCopy: (copy) =>
      Effect.gen(function* () {
        yield* checkHandle(copy);
        const claim = yield* claims.retireCopy(copy.instance);

        if (claim === undefined && copy.unconfirmed !== true) {
          return yield* new Internal({
            message: `No Boxd ownership record for published copy ${copy.instance}`,
          });
        }

        yield* held.remove(claim);
      }),
    exec: (machine, command) =>
      Effect.andThen(
        running(machine),
        Exec.exec(api.open, machine.handle, command)
      ),
  };

  return runtime;
});

export const layer = (settings: Api.Settings, host: Host) =>
  Layer.effect(
    Runtime,
    Effect.flatMap(Api.make(settings), (api) => make(api, host))
  );
