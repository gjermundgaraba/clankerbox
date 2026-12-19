import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Internal, RuntimeName } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Exit, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import * as Claims from "../../src/platform/boat/claims.ts";
import { tombstoned } from "../../src/platform/boat/tombstones.ts";
import type { MarkedMachine } from "../../src/platform/boat/tombstones.ts";
import { Handle } from "../../src/runtime.ts";
import type { Target } from "../../src/runtime.ts";

const instance = (n: number) => `${n}`.repeat(32);

const machine = (n: number): MarkedMachine => ({
  instance: instance(n),
  handle: Handle.make(`m-${n}`),
});

const sizes = { cpu: 1, memoryMiB: 1024, diskGiB: 8 };

const identity = (n: number) => ({ name: `m${n}`, instance: instance(n) });

const account = (held: MarkedMachine[]) => {
  const state = { lists: 0, failing: 0 };
  const deleted: Handle[] = [];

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
      make: () => Effect.succeed({ handle: Handle.make("made"), sizes }),
      delete: (target: Target & { handle: Handle }) =>
        Effect.suspend(() => {
          if (state.failing > 0) {
            state.failing -= 1;

            return Effect.fail(new Internal({ message: "EBUSY" }));
          }

          deleted.push(target.handle);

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
    "lists nothing while it keeps no tombstone, and then deletes only a buried instance",
    () =>
      Effect.gen(function* () {
        const kept = machine(1);
        const late = machine(2);
        const provider = account([kept, late]);

        const { runtime, sweep } = tombstoned(provider.runtime, {
          claims: yield* Claims.make(yield* scratch, "host"),
          marked: provider.marked,
        });

        yield* sweep;

        const unburied = provider.state.lists;

        yield* runtime.delete({ ...identity(2), handle: undefined });
        yield* sweep;

        expect(unburied).toBe(0);
        expect(provider.deleted).toStrictEqual([late.handle]);
        expect(provider.held).toStrictEqual([kept]);
      })
  );

  it.effect(
    "imports shipped retirements and never forgets a delete after an empty sweep and restart",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const fs = yield* FileSystem.FileSystem;
        const old = `${dir}/tombstones.json`;
        yield* fs.writeFileString(
          old,
          JSON.stringify([
            { instance: instance(1), buriedAt: "2026-01-01T00:00:00.000Z" },
          ])
        );
        const open = Claims.make(dir, "host");
        const provider = account([]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { runtime, sweep } = tombstoned(provider.runtime, {
              claims: yield* open,
              marked: provider.marked,
            });

            yield* runtime.delete({ ...identity(2), handle: undefined });
            yield* TestClock.adjust("25 hours");
            yield* sweep;
          })
        );
        yield* fs.remove(`${dir}/initialized`, { recursive: true });
        yield* fs.writeFileString(old, "must not import again");

        const { runtime, sweep } = tombstoned(provider.runtime, {
          claims: yield* open,
          marked: provider.marked,
        });

        for (const id of [1, 2]) {
          expect(
            yield* Effect.flip(
              runtime.make({ ...identity(id), ...sizes }, origin)
            )
          ).toMatchObject({ _tag: "Internal" });
        }

        provider.held.push(machine(1), machine(2));
        provider.state.failing = 1;
        yield* sweep;
        yield* sweep;
        expect(provider.held).toStrictEqual([]);
      })
  );

  it.effect(
    "refuses incompatible saves intact, wrong owners and a lost or truncated store",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* scratch;
        const open = Claims.make(dir, "host");
        const saves = `${dir}/saves`;
        yield* fs.makeDirectory(saves);
        yield* fs.writeFileString(`${saves}/unresolved`, "pending");
        expect(yield* Effect.scoped(Effect.flip(open))).toMatchObject({
          _tag: "CannotStart",
        });
        expect(yield* fs.readFileString(`${saves}/unresolved`)).toBe("pending");
        yield* fs.rename(`${saves}/unresolved`, `${dir}/aside`);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* open;
            yield* Effect.flip(open);
          })
        );
        yield* Effect.scoped(Effect.flip(Claims.make(dir, "other")));
        const file = `${dir}/boat.db`;
        yield* fs.remove(file);
        yield* Effect.scoped(Effect.flip(open));
        yield* fs.writeFileString(file, "");
        yield* Effect.scoped(Effect.flip(open));
      })
  );

  it.effect(
    "a failed write cannot acknowledge a retirement or short-circuit its retry",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const open = Claims.make(dir, "host");
        const provider = account([]);
        yield* Effect.scoped(open);
        yield* Effect.sync(() => {
          using db = new DatabaseSync(`${dir}/boat.db`);
          db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON retired
          WHEN NEW.instance='${instance(2)}' AND NOT EXISTS(SELECT 1 FROM retired)
          BEGIN SELECT RAISE(ABORT,'test failure'); END`);
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { runtime } = tombstoned(provider.runtime, {
              claims: yield* open,
              marked: provider.marked,
            });

            const remove = (id: number) =>
              runtime.delete({ ...identity(id), handle: undefined });

            expect(yield* Effect.flip(remove(2))).toMatchObject({
              _tag: "Internal",
            });
            yield* remove(1);
            yield* remove(2);
          })
        );

        const { runtime } = tombstoned(provider.runtime, {
          claims: yield* open,
          marked: provider.marked,
        });

        yield* Effect.flip(runtime.make({ ...identity(2), ...sizes }, origin));
      })
  );

  it.effect("a sweep that dies is logged, and the next sweep runs", () =>
    Effect.gen(function* () {
      const late = machine(2);
      const provider = account([late]);
      let lists = 0;

      const { runtime, sweep } = tombstoned(provider.runtime, {
        claims: yield* Claims.make(yield* scratch, "host"),
        marked: Effect.suspend(() => {
          lists += 1;

          return lists === 1 ? Effect.die("bug") : provider.marked;
        }),
      });

      yield* runtime.delete({ ...identity(2), handle: undefined });

      const died = yield* Effect.exit(sweep);

      yield* sweep;

      expect(Exit.isSuccess(died)).toBe(true);
      expect(provider.held).toStrictEqual([]);
    })
  );
});
