import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import { expect } from "vite-plus/test";

import { make } from "../../src/platform/boxd/claims.ts";

layer(NodeServices.layer)((it) => {
  it.effect(
    "only one writer can open a host's claims, even after restart",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const open = make(dir, "host", "account");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* open;
            yield* first.reserve("one", "base");
            expect((yield* Effect.flip(open))._tag).toBe("CannotStart");
          })
        );

        yield* Effect.scoped(Effect.flip(make(dir, "other", "account")));
        yield* Effect.scoped(Effect.flip(make(dir, "host", "other")));

        const next = yield* open;
        yield* Effect.flip(next.reserve("one", "base"));
        expect((yield* next.get("one"))?.source).toBe("base");
      })
  );

  it.effect("refuses an incompatible database rather than claiming it", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;

      yield* Effect.sync(() => {
        using db = new DatabaseSync(`${dir}/boxd.db`);
        db.exec("CREATE TABLE unrelated(id INTEGER PRIMARY KEY)");
      });

      expect((yield* Effect.flip(make(dir, "host", "account")))._tag).toBe(
        "CannotStart"
      );
    })
  );

  it.effect(
    "retirement fences publication and keeps the exact VM across retries",
    () =>
      Effect.gen(function* () {
        const open = make(yield* scratch, "host", "account");

        const retiring = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* open;
            yield* first.reserve("builder", "base");
            yield* first.bind("builder", "vm");
            yield* Effect.flip(first.retire("builder", "other"));
            expect((yield* first.get("builder"))?.retiring).toBe(false);

            return yield* first.retire("builder", "vm");
          })
        );

        const next = yield* open;
        yield* Effect.flip(next.publish("builder", "vm", "copy"));
        yield* Effect.flip(next.bind("builder", "other"));
        expect(retiring).toMatchObject({ vm: "vm", retiring: true });
        expect(yield* next.retire("builder", undefined)).toStrictEqual(
          retiring
        );
      })
  );
});
