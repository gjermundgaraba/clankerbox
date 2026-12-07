import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Internal, RuntimeName } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  PlatformError,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { tombstoned } from "../../src/platform/tombstones.ts";
import type { MarkedMachine } from "../../src/platform/tombstones.ts";
import { Handle } from "../../src/runtime.ts";
import type { Target } from "../../src/runtime.ts";

const instance = (n: number) => `${n}`.repeat(32);

const machine = (n: number): MarkedMachine => ({
  instance: instance(n),
  handle: Handle.make(`m-${n}`),
  checkpoints: [Handle.make(`c-${n}`)],
});

const sizes = { cpu: 1, ramMib: 1024, diskGib: 8 };

const identity = (n: number) => ({ name: `m${n}`, instance: instance(n) });

const account = (held: MarkedMachine[]) => {
  const state = { lists: 0, failing: 0, made: 0 };
  const deleted: Array<{ handle: Handle; kept: Handle[] }> = [];

  return {
    state,
    deleted,
    held,
    marked: Effect.sync(() => {
      state.lists += 1;

      return [...held];
    }),
    runtime: {
      traits: { runtime: RuntimeName.make("fake") },
      make: () =>
        Effect.sync(() => {
          state.made += 1;

          return { handle: Handle.make("made"), sizes };
        }),
      delete: (
        target: Target & { handle: Handle },
        keep: ReadonlySet<Handle>
      ) =>
        Effect.suspend(() => {
          if (state.failing > 0) {
            state.failing -= 1;

            return Effect.fail(new Internal({ message: "EBUSY" }));
          }

          deleted.push({ handle: target.handle, kept: [...keep] });

          const at = held.findIndex(({ handle }) => handle === target.handle);

          if (at !== -1) {
            held.splice(at, 1);
          }

          return Effect.void;
        }),
    },
  };
};

const origin = { _tag: "image", image: "debian" } as const;

layer(NodeServices.layer)((it) => {
  it.effect(
    "lists nothing while it keeps no tombstone, and then deletes only a buried instance, keeping every checkpoint it holds",
    () =>
      Effect.gen(function* () {
        const kept = machine(1);
        const late = machine(2);
        const provider = account([kept, late]);

        const { runtime, sweep } = yield* tombstoned(provider.runtime, {
          dir: yield* scratch,
          marked: provider.marked,
        });

        yield* sweep;

        const unburied = provider.state.lists;

        yield* runtime.delete({ ...identity(2), handle: undefined }, new Set());
        yield* sweep;

        expect(unburied).toBe(0);
        expect(provider.deleted).toStrictEqual([
          { handle: late.handle, kept: late.checkpoints },
        ]);
        expect(provider.held).toStrictEqual([kept]);
      })
  );

  it.effect(
    "buries only once the inner delete has answered, and a second burial changes nothing",
    () =>
      Effect.gen(function* () {
        const late = machine(2);
        const provider = account([]);

        const { runtime, sweep } = yield* tombstoned(provider.runtime, {
          dir: yield* scratch,
          marked: provider.marked,
        });

        provider.state.failing = 1;

        const failed = yield* Effect.exit(
          runtime.delete({ ...identity(2), handle: late.handle }, new Set())
        );

        const unburied = yield* Effect.exit(
          runtime.make({ ...identity(2), ...sizes }, origin, 22)
        );

        yield* runtime.delete({ ...identity(2), handle: undefined }, new Set());
        yield* TestClock.adjust("23 hours");
        yield* runtime.delete({ ...identity(2), handle: undefined }, new Set());
        yield* TestClock.adjust("1 hour");
        yield* sweep;

        expect(Exit.isFailure(failed)).toBe(true);
        expect(Exit.isSuccess(unburied)).toBe(true);
        expect(
          Exit.isSuccess(
            yield* Effect.exit(
              runtime.make({ ...identity(2), ...sizes }, origin, 22)
            )
          )
        ).toBe(true);
        expect(provider.state.made).toBe(2);
      })
  );

  it.effect(
    "keeps a tombstone past its day while the latest sweep still listed its machine, and forgets it at the first whose list finds nothing",
    () =>
      Effect.gen(function* () {
        const late = machine(2);
        const provider = account([]);

        const { runtime, sweep } = yield* tombstoned(provider.runtime, {
          dir: yield* scratch,
          marked: provider.marked,
        });

        const made = (n: number) =>
          Effect.exit(runtime.make({ ...identity(n), ...sizes }, origin, 22));

        yield* runtime.delete({ ...identity(2), handle: undefined }, new Set());
        yield* TestClock.adjust("25 hours");

        provider.held.push(late);
        provider.state.failing = 1;
        yield* sweep;

        const whileFailing = yield* made(2);

        yield* sweep;

        const onceDeleted = yield* made(2);

        yield* sweep;

        const listsOnceForgotten = provider.state.lists;

        yield* sweep;

        expect(Exit.isFailure(whileFailing)).toBe(true);
        expect(Exit.isFailure(onceDeleted)).toBe(true);
        expect(provider.held).toStrictEqual([]);
        expect(Exit.isSuccess(yield* made(2))).toBe(true);
        expect(provider.state.lists).toBe(listsOnceForgotten);
      })
  );

  it.effect(
    "answers a delete only once its tombstone is written, so a retry after a failed write writes it again",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* scratch;
        const provider = account([]);

        const before = yield* tombstoned(provider.runtime, {
          dir,
          marked: provider.marked,
        });

        const deleted = () =>
          Effect.exit(
            before.runtime.delete(
              { ...identity(2), handle: undefined },
              new Set()
            )
          );

        yield* fs.makeDirectory(`${dir}/tombstones.json.next`);

        const unwritten = yield* deleted();

        yield* fs.remove(`${dir}/tombstones.json.next`, { recursive: true });

        const retried = yield* deleted();

        const after = yield* tombstoned(provider.runtime, {
          dir,
          marked: provider.marked,
        });

        expect(Exit.isFailure(unwritten)).toBe(true);
        expect(Exit.isSuccess(retried)).toBe(true);
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              after.runtime.make({ ...identity(2), ...sizes }, origin, 22)
            )
          )
        ).toBe(true);
        expect(provider.state.made).toBe(0);
      })
  );

  it.effect(
    "a delete cut while it writes its tombstone leaves no write behind, so its retry answers and the instance stays buried",
    () =>
      Effect.gen(function* () {
        const files = new Map<string, string>();
        const reached = yield* Deferred.make<undefined>();
        let landing: (() => void) | undefined;
        let renames = 0;

        const moved = (from: string, to: string) => {
          const text = files.get(from);

          if (text === undefined) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: from,
              })
            );
          }

          files.delete(from);
          files.set(to, text);

          return Effect.undefined;
        };

        const land = Effect.sync(() => {
          const late = landing;

          landing = undefined;
          late?.();
        });

        const fs = FileSystem.makeNoop({
          makeDirectory: () => Effect.void,
          exists: (path) => Effect.sync(() => files.has(path)),
          readFileString: (path) => Effect.sync(() => files.get(path) ?? ""),
          writeFileString: (path, text) =>
            Effect.andThen(
              Effect.sync(() => files.set(path, text)),
              land
            ),
          rename: (from, to) =>
            Effect.suspend(() => {
              renames += 1;

              return renames === 1
                ? Effect.andThen(
                    Deferred.succeed(reached, undefined),
                    Effect.callback<undefined, PlatformError.PlatformError>(
                      (resume) => {
                        landing = () => {
                          resume(moved(from, to));
                        };
                      }
                    )
                  )
                : moved(from, to);
            }),
        });

        const provider = account([]);

        const kept = () =>
          tombstoned(provider.runtime, {
            dir: "/state",
            marked: provider.marked,
          }).pipe(Effect.provideService(FileSystem.FileSystem, fs));

        const { runtime } = yield* kept();

        const deleted = () =>
          runtime.delete({ ...identity(2), handle: undefined }, new Set());

        const deleting = yield* Effect.forkChild(deleted());

        yield* Deferred.await(reached);

        const cut = yield* Effect.forkChild(Fiber.interrupt(deleting));
        const retrying = yield* Effect.forkChild(Effect.exit(deleted()));

        yield* Effect.repeat(Effect.yieldNow, { times: 10 });
        yield* land;
        yield* Fiber.join(cut);

        const retried = yield* Fiber.join(retrying);
        const after = yield* kept();

        expect(Exit.isSuccess(retried)).toBe(true);
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              after.runtime.make({ ...identity(2), ...sizes }, origin, 22)
            )
          )
        ).toBe(true);
      })
  );

  it.effect("a sweep that dies is logged, and the next sweep runs", () =>
    Effect.gen(function* () {
      const late = machine(2);
      const provider = account([late]);
      let lists = 0;

      const { runtime, sweep } = yield* tombstoned(provider.runtime, {
        dir: yield* scratch,
        marked: Effect.suspend(() => {
          lists += 1;

          return lists === 1 ? Effect.die("bug") : provider.marked;
        }),
      });

      yield* runtime.delete({ ...identity(2), handle: undefined }, new Set());

      const died = yield* Effect.exit(sweep);

      yield* sweep;

      expect(Exit.isSuccess(died)).toBe(true);
      expect(provider.held).toStrictEqual([]);
    })
  );

  it.effect(
    "keeps its tombstones across a restart, refusing a make of a buried instance and sweeping what lands of it",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const late = machine(2);
        const provider = account([]);

        const before = yield* tombstoned(provider.runtime, {
          dir,
          marked: provider.marked,
        });

        yield* before.runtime.delete(
          { ...identity(2), handle: undefined },
          new Set()
        );

        const after = yield* tombstoned(provider.runtime, {
          dir,
          marked: provider.marked,
        });

        const remade = yield* Effect.exit(
          after.runtime.make({ ...identity(2), ...sizes }, origin, 22)
        );

        provider.held.push(late);
        yield* after.sweep;

        expect(Exit.isFailure(remade)).toBe(true);
        expect(provider.state.made).toBe(0);
        expect(provider.held).toStrictEqual([]);
      })
  );
});
