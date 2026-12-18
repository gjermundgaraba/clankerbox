import { randomUUID } from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { make, SweepEvery } from "../../src/platform/boxd/boxd.ts";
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

  return { ...fake, start };
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

runtimeContract({
  name: "boxd",
  image,
  sizes,
  larger,
  fixture: Effect.gen(function* () {
    const { start, faults, forks, unmarked } = yield* provider;

    return {
      runtime: yield* Effect.orDie(start),
      faults,
      unmarked,
      dispatches: (instance: string) =>
        forks.filter((sent) => sent === instance).length,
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
  "after a restart on either side of publication only the owner can destroy the original disk",
  () =>
    Effect.gen(function* () {
      for (const published of [false, true]) {
        const { start, vms, forks, faults } = yield* provider;
        const source = machine(1);
        const copy = { name: "web", instance: machine(2).instance };

        const builder = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* start;
            yield* faults.dropAnswer("make");
            const { handle } = yield* runtime.make(source, fromImage, 2222);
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

        expect(forks).toStrictEqual([source.instance]);

        if (published) {
          yield* Effect.flip(runtime.start(builder));
          yield* Effect.flip(runtime.resize(builder, larger));
          yield* runtime.delete(builder);
          yield* runtime.delete({ ...source, handle: undefined });
          yield* runtime.checkCopy({ ...derived, ...sizes });
        } else {
          yield* runtime.deleteCopy(derived);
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
            yield* Effect.flip(runtime.make(absent, fromImage, 2222));
            yield* runtime.delete({ ...absent, handle: undefined });
          }

          const release = yield* faults.landLate;
          expect(
            yield* Effect.flip(runtime.make(late, fromImage, 2222))
          ).toMatchObject({ _tag: "Internal" });
          yield* runtime.delete({ ...late, handle: undefined });

          return { land: release };
        })
      );

      const runtime = yield* start;
      yield* Effect.flip(runtime.make(late, fromImage, 2222));
      yield* Effect.flip(runtime.make(neverSent, fromImage, 2222));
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
      yield* Effect.flip(runtime.make(machine(n), fromImage, 2222));
    }

    vms.set(image, base);
    publicRoutes.add(image);
    yield* Effect.flip(runtime.make(machine(n + 1), fromImage, 2222));
    expect(forks).toStrictEqual([]);
    expect(vms.get(image)).toStrictEqual(base);
  })
);
