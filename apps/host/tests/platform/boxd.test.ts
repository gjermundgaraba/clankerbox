import { randomUUID } from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import * as Operations from "../../src/operations.ts";
import { make, SweepEvery } from "../../src/platform/boxd/boxd.ts";
import { Runtime, stateIn, stateReadWait } from "../../src/runtime.ts";
import { runtimeContract } from "../runtime-contract.ts";
import { fakeBoxd, image, larger, sizes } from "./fake-boxd.ts";

const provider = Effect.gen(function* () {
  const dir = yield* scratch;
  const fake = yield* fakeBoxd(dir);

  const host = {
    id: "boxd",
    stateDir: dir,
    bases: new Map([["ubuntu", image]]),
  };

  const start = make(fake.api, host).pipe(
    Effect.provideService(SweepEvery, Duration.millis(100)),
    Effect.provide(NodeServices.layer)
  );

  const emptyState = make(fake.api, { ...host, stateDir: `${dir}/empty` }).pipe(
    Effect.provide(NodeServices.layer)
  );

  return { ...fake, start, emptyState, host };
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

runtimeContract({
  name: "boxd",
  image,
  sizes,
  larger,
  fixture: Effect.gen(function* () {
    const { start, faults, forks, unmarked, vms } = yield* provider;

    return {
      runtime: yield* Effect.orDie(start),
      faults,
      unmarked,
      inventory: (instance: string) => ({
        dispatches: forks.filter((sent) => sent === instance).length,
        disks: [...vms.values()].filter((vm) => vm.instance === instance)
          .length,
      }),
    };
  }),
});

const fromImage = { _tag: "image", image } as const;

const machine = (n: number) => ({
  name: "work",
  instance: n.toString(16).padStart(32, "0"),
  ...sizes,
});

it.effect(
  "reading a newly visible child leaves its fork reply free to bind the claim",
  () =>
    Effect.gen(function* () {
      const { api, host, forks } = yield* provider;
      const visible = yield* Deferred.make<undefined>();
      const reply = yield* Deferred.make<undefined>();

      const runtime = yield* make(
        {
          ...api,
          fork: (source, instance) =>
            api.fork(source, instance).pipe(
              Effect.tap(() => Deferred.succeed(visible, undefined)),
              Effect.tap(() => Deferred.await(reply))
            ),
        },
        host
      );

      const operations = yield* Operations.make(host).pipe(
        Effect.provideService(Runtime, runtime)
      );

      const child = machine(1);
      const making = yield* Effect.forkChild(runtime.make(child, fromImage));
      yield* Deferred.await(visible);
      const reading = yield* operations.read([child]);
      yield* Deferred.succeed(reply, undefined);
      const { handle } = yield* Fiber.join(making);
      expect(reading).toStrictEqual([{ name: child.name, state: "unknown" }]);
      expect(yield* runtime.find(child)).toBe(handle);
      expect(forks).toStrictEqual([child.instance]);
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "stalled ID confirmations leave listed machines and completed reads visible",
  () =>
    Effect.gen(function* () {
      const { api, host } = yield* provider;
      const stalled = new Set<string>();
      const listed = machine(6);
      let offline = false;

      const runtime = yield* make(
        {
          ...api,
          list: Effect.suspend(() =>
            offline
              ? Effect.never
              : Effect.map(api.list, (vms) =>
                  vms.filter((vm) => vm.instance === listed.instance)
                )
          ),
          get: (id) => (stalled.has(id) ? Effect.never : api.get(id)),
        },
        host
      );

      const rows = [];

      for (let n = 1; n <= 6; n += 1) {
        const child = { ...machine(n), name: `vm${n}` };
        const { handle } = yield* runtime.make(child, fromImage);

        if (n > 1 && n < 6) {
          stalled.add(handle);
        }

        rows.push(n === 1 ? child : { ...child, handle });
      }

      const reading = yield* Effect.forkChild(runtime.observe(rows));
      yield* TestClock.adjust(stateReadWait);
      const seen = yield* Fiber.join(reading);
      expect(rows.map((row) => stateIn(seen, row))).toStrictEqual([
        "running",
        "unknown",
        "unknown",
        "unknown",
        "unknown",
        "running",
      ]);

      offline = true;

      const failed = yield* Effect.forkChild(
        Effect.flip(runtime.observe(rows))
      );

      yield* TestClock.adjust(stateReadWait);
      expect((yield* Fiber.join(failed))._tag).toBe("Internal");
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "after a restart on either side of publication only the owner can destroy the original disk",
  () =>
    Effect.gen(function* () {
      for (const published of [false, true]) {
        const { start, vms, forks, faults, emptyState } = yield* provider;
        const source = machine(1);
        const copy = { name: "web", instance: machine(2).instance };

        const builder = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* start;
            yield* faults.dropAnswer("make");
            const { handle } = yield* runtime.make(source, fromImage);
            const target = { ...source, handle };

            yield* runtime.stop(target);

            if (published) {
              yield* runtime.publish(target, copy);
            }

            return target;
          })
        );

        const runtime = yield* start;
        const derived = { ...copy, handle: runtime.derivedCopyHandle(copy) };

        expect(stateIn(yield* runtime.observe([source]), source)).toBe(
          published ? "missing" : "stopped"
        );
        expect(forks).toStrictEqual([source.instance]);
        const wiped = yield* emptyState;

        yield* Effect.flip(
          published ? wiped.deleteCopy(derived) : wiped.delete(builder)
        );

        expect(vms.has(builder.handle)).toBe(true);

        if (published) {
          yield* Effect.flip(runtime.start(builder));
          yield* Effect.flip(runtime.resize(builder, larger));
          yield* runtime.delete(builder);
          yield* runtime.delete({ ...source, handle: undefined });
          yield* runtime.checkCopy({ ...derived, ...sizes });
        } else {
          yield* runtime.deleteCopy({ ...derived, unconfirmed: true });
        }

        expect(vms.get(builder.handle)).toMatchObject({
          ...sizes,
          state: "stopped",
        });

        yield* faults.dropAnswer("delete");

        yield* published
          ? runtime.deleteCopy(derived)
          : runtime.delete(builder);

        expect([...vms.keys()]).toStrictEqual([image]);
      }
    })
);

it.effect(
  "clears a late fork behind a page of empty claims after restart without adopting ambiguous or unclaimed VMs",
  () =>
    Effect.gen(function* () {
      const { start, faults, forks, vms } = yield* provider;
      const late = machine(65);
      const neverSent = machine(67);

      const { land } = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* start;

          yield* runtime.delete({ ...neverSent, handle: undefined });

          for (let i = 1; i < 65; i += 1) {
            const absent = machine(i);
            yield* Effect.asVoid(faults.landLate);
            yield* Effect.flip(runtime.make(absent, fromImage));
            yield* runtime.delete({ ...absent, handle: undefined });
          }

          const release = yield* faults.landLate;
          expect(
            yield* Effect.flip(runtime.make(late, fromImage))
          ).toMatchObject({ _tag: "Internal" });
          yield* runtime.delete({ ...late, handle: undefined });

          return { land: release };
        })
      );

      const runtime = yield* start;
      yield* Effect.flip(runtime.make(late, fromImage));
      yield* Effect.flip(runtime.make(neverSent, fromImage));
      expect(forks).toHaveLength(65);
      yield* land;

      const child = yield* Effect.orDie(
        Effect.fromNullishOr(
          [...vms.values()].find((vm) => vm.instance === late.instance)
        )
      );

      const duplicate = randomUUID();
      const foreign = randomUUID();

      vms.set(duplicate, { ...child, id: duplicate });
      yield* Effect.flip(runtime.find(late));
      vms.set(foreign, {
        ...child,
        id: foreign,
        instance: machine(66).instance,
      });
      yield* TestClock.adjust("200 millis");
      expect([...vms.keys()]).toStrictEqual([
        image,
        child.id,
        duplicate,
        foreign,
      ]);

      vms.delete(duplicate);
      yield* TestClock.adjust("200 millis");
      expect([...vms.keys()]).toStrictEqual([image, foreign]);

      vms.set(duplicate, { ...child, id: duplicate });
      vms.set(child.id, child);
      yield* TestClock.adjust("200 millis");
      expect([...vms.keys()]).toStrictEqual([image, foreign, duplicate]);
    })
);

it.effect("never forks a public, timed, foreign or sleeping base", () =>
  Effect.gen(function* () {
    const { start, vms, forks, publicRoutes } = yield* provider;
    const runtime = yield* start;
    const base = yield* Effect.orDie(Effect.fromNullishOr(vms.get(image)));

    let n = 0;

    for (const drift of [
      { private: false },
      { owned: false },
      { timersOff: false },
      { state: "standby" },
      { state: "running" },
    ]) {
      n += 1;
      vms.set(image, { ...base, ...drift });
      yield* Effect.flip(runtime.make(machine(n), fromImage));
    }

    vms.set(image, base);
    publicRoutes.add(image);
    yield* Effect.flip(runtime.make(machine(n + 1), fromImage));
    expect(forks).toStrictEqual([]);
    expect(vms.get(image)).toStrictEqual(base);
  })
);

it.effect(
  "a returned UUID with no creation mark stays unresolved across restart without authorizing deletion",
  () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const { api, vms } = yield* fakeBoxd(dir);
      const child = machine(1);

      const start = make(
        {
          ...api,
          fork: (source, instance) =>
            api.fork(source, instance).pipe(
              Effect.tap((id) =>
                Effect.sync(() => {
                  const vm = vms.get(id);

                  if (vm !== undefined) {
                    vms.set(id, { ...vm, instance: undefined });
                  }
                })
              )
            ),
        },
        { id: "boxd", stateDir: dir, bases: new Map([["ubuntu", image]]) }
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* start;
          yield* Effect.flip(runtime.make(child, fromImage));
        })
      );
      const restarted = yield* start;

      const error = yield* Effect.flip(
        restarted.delete({ ...child, handle: undefined })
      );

      const id = [...vms.keys()].find((key) => key !== image);
      expect(id).toBeDefined();
      expect(error.message).toContain(id);
      expect(vms.size).toBe(2);
    }).pipe(Effect.provide(NodeServices.layer))
);
