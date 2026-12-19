import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { layer } from "@effect/vitest";
import { TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import type { Transfer } from "@gjermundgaraba/clankerbox-sdk";
import {
  exists,
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Deferred, Effect, Fiber, FileSystem, Stream } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { archives } from "../../src/platform/archives/archives.ts";
import { CompletionRefused } from "../../src/platform/archives/store.ts";
import type { Store } from "../../src/platform/archives/store.ts";
import { space, storage } from "./archives/store.ts";

const interrupted = Effect.fail(
  new TransferFailed({ reason: "interrupted", message: "disconnected" })
);

const valid = { suffix: ".smolmachine", validate: () => Effect.void };
const quiet = () => undefined;

const fixture = Effect.fnUntraced(function* () {
  const dir = yield* scratch;
  const file = `${dir}/source`;
  yield* write(file, "pack");
  const { store, objects, uploads } = storage();
  const output = { instance: "new", scope: store.scope };

  const host = (changes: Partial<Store> = {}) =>
    archives({ ...store, ...changes }, dir, 4, valid);

  return { dir, file, objects, uploads, store, output, host };
});

layer(NodeFileSystem.layer)((it) => {
  it.effect(
    "only confirms retirement after the one outstanding completion lands, even across reboots",
    () =>
      Effect.gen(function* () {
        const { file, objects, store, host, output } = yield* fixture();
        const lost = yield* host({ complete: () => interrupted });
        yield* Effect.flip(lost.publish(output, file, quiet));

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const restarted = yield* host();
          expect((yield* Effect.flip(restarted.remove(output))).reason).toBe(
            "interrupted"
          );
        }

        yield* store.complete(output.instance, "upload-new", []);
        const again = yield* host();
        yield* again.remove(output);
        expect(objects.size).toBe(0);
      })
  );

  it.effect(
    "aborts only the reserved upload after a lost initiation or part, or explicit completion refusal",
    () =>
      Effect.gen(function* () {
        const { file, uploads, store, host, output } = yield* fixture();
        const unrelated = yield* store.initiate("newer");

        for (const broken of [
          {
            initiate: (instance: string) =>
              Effect.andThen(store.initiate(instance), interrupted),
          },
          { part: () => interrupted },
          { complete: () => Effect.fail(new CompletionRefused()) },
        ]) {
          const publisher = yield* host(broken);
          yield* Effect.flip(publisher.publish(output, file, quiet));
          const reboot = yield* host();
          yield* reboot.remove(output);
          expect([...uploads.keys()]).toStrictEqual([unrelated]);
        }
      })
  );

  it.effect(
    "refuses an archive above the multipart limit before opening an upload",
    () =>
      Effect.gen(function* () {
        const { host, file, output, store, uploads } = yield* fixture();
        const fs = yield* FileSystem.FileSystem;
        yield* fs.truncate(file, 167_772_160_001);

        const publisher = yield* host({
          initiate: (instance) =>
            Effect.andThen(store.initiate(instance), interrupted),
        });

        const failed = yield* Effect.flip(
          publisher.publish(output, file, quiet)
        );

        expect(uploads.size).toBe(0);
        expect(failed.reason).toBe("incompatible");
      })
  );

  it.effect("gives upload and readback two hours together to publish", () =>
    Effect.gen(function* () {
      const publish = Effect.fnUntraced(function* (readback: Duration.Input) {
        const { file, host, output, store } = yield* fixture();

        const publisher = yield* host({
          part: (...args) =>
            Effect.andThen(TestClock.adjust("50 minutes"), store.part(...args)),
          read: (instance) =>
            Stream.unwrap(
              Effect.as(TestClock.adjust(readback), store.read(instance))
            ),
        });

        return yield* publisher.publish(output, file, quiet);
      });

      expect((yield* publish("69 minutes")).bytes).toBe(4);
      expect((yield* Effect.flip(publish("70 minutes"))).reason).toBe(
        "interrupted"
      );
    })
  );

  it.effect(
    "requires verified stored bytes to publish and refuses cleanup in a different scope",
    () =>
      Effect.gen(function* () {
        const { file, objects, host, output } = yield* fixture();

        const publisher = yield* host({
          read: () => Stream.succeed(Buffer.from("fail")),
        });

        const failed = yield* Effect.flip(
          publisher.publish(output, file, quiet)
        );

        expect(failed.reason).toBe("integrity");
        const other = yield* host({ scope: "other" });
        expect((yield* Effect.flip(other.remove(output))).reason).toBe(
          "incompatible"
        );
        expect(objects.has(output.instance)).toBe(true);
      })
  );

  it.effect(
    "one fetch survives a cancelled cold and warm waiter, shares progress and holds space through use",
    () =>
      Effect.gen(function* () {
        const { file, host, output } = yield* fixture();
        const publisher = yield* host();
        const source = yield* publisher.publish(output, file, quiet);

        const next = yield* publisher.publish(
          { ...output, instance: "another" },
          file,
          quiet
        );

        const resume = yield* Deferred.make<undefined>();
        let downloads = 0;

        const reader = yield* host({
          read: () =>
            Stream.suspend(() => {
              downloads += 1;

              return Stream.concat(
                Stream.succeed(Buffer.from("pa")),
                Stream.fromEffect(
                  Effect.as(Deferred.await(resume), Buffer.from("ck"))
                )
              );
            }),
        });

        const wait = Effect.fnUntraced(function* (done: number) {
          const reached = yield* Deferred.make<undefined>();
          const samples: Array<Transfer | undefined> = [];

          const fiber = yield* reader
            .acquire(source, (sample) => {
              samples.push(sample);

              if (sample?.done === done) {
                Deferred.doneUnsafe(reached, Effect.undefined);
              }
            })
            .pipe(Effect.scoped, Effect.forkChild);

          yield* Deferred.await(reached);

          return { fiber, samples };
        });

        const first = yield* wait(2);
        const second = yield* wait(2);
        yield* Fiber.interrupt(first.fiber);
        expect((yield* Effect.flip(reader.probe(next))).reason).toBe("space");
        yield* Deferred.succeed(resume, undefined);
        const path = yield* Fiber.join(second.fiber);
        expect(yield* read(path)).toBe("pack");
        expect(second.samples).toContainEqual({
          phase: "download",
          done: 4,
          total: 4,
        });
        expect(second.samples.at(-1)).toBeUndefined();
        const warm = yield* wait(0);
        yield* Fiber.interrupt(warm.fiber);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* reader.acquire(source, quiet);
            expect(
              (yield* Effect.flip(reader.acquire(next, quiet))).reason
            ).toBe("space");
            expect(yield* exists(path)).toBe(true);
          })
        );
        expect(downloads).toBe(1);
        yield* reader.probe(next);
        expect(yield* exists(path)).toBe(true);
        yield* Effect.scoped(reader.acquire(next, quiet));
        expect(yield* exists(path)).toBe(false);
      })
  );

  it.effect(
    "checks the space actually freed by eviction and checks again after the download",
    () =>
      Effect.gen(function* () {
        const { store, dir, output, file, host } = yield* fixture();
        const publisher = yield* host();
        const source = yield* publisher.publish(output, file, quiet);

        const oversized = yield* publisher.publish(
          { ...output, instance: "oversized" },
          file,
          quiet
        );

        const free = yield* space(dir, 10);
        const files = new Set(["old"]);

        const reader = yield* archives(
          {
            ...store,
            read: (instance) =>
              Stream.suspend(() => {
                free(7);

                return store.read(instance);
              }),
          },
          dir,
          8,
          {
            dir,
            inventory: Effect.succeed([{ key: "old", bytes: 8, time: 0 }]),
            bytes: ({ instance }) => (instance === oversized.instance ? 9 : 8),
            install: () => Effect.succeed("new"),
            reuse: () => Effect.succeed("old"),
            remove: (key) =>
              Effect.sync(() => {
                files.delete(key);
              }),
          }
        );

        expect((yield* Effect.flip(reader.probe(oversized))).reason).toBe(
          "space"
        );
        const use = Effect.scoped(reader.acquire(source, quiet));
        expect((yield* Effect.flip(use)).reason).toBe("space");
        expect(files.size).toBe(0);
        free(12);
        expect((yield* Effect.flip(use)).reason).toBe("space");
      })
  );

  it.effect(
    "overlapping downloads reserve their imports once and keep each reservation until installation ends",
    () =>
      Effect.gen(function* () {
        const { store, dir, output, file } = yield* fixture();
        const free = yield* space(dir, 24);
        const importing = yield* Deferred.make<undefined>();

        const reader = yield* archives(store, dir, 16, {
          dir,
          inventory: Effect.succeed([]),
          bytes: () => 8,
          install: ({ instance }) =>
            Effect.gen(function* () {
              if (instance === output.instance) {
                free(16);
                yield* Deferred.succeed(importing, undefined);

                return yield* Effect.never;
              }

              return instance;
            }),
          reuse: ({ instance }) => Effect.succeed(instance),
          remove: () => Effect.void,
        });

        const a = yield* reader.publish(output, file, quiet);

        const b = yield* reader.publish(
          { ...output, instance: "b" },
          file,
          quiet
        );

        const first = yield* reader
          .acquire(a, quiet)
          .pipe(Effect.scoped, Effect.forkChild);

        yield* Deferred.await(importing);
        expect(
          (yield* Effect.flip(Effect.scoped(reader.stage(13)))).reason
        ).toBe("space");
        expect(yield* Effect.scoped(reader.acquire(b, quiet))).toBe("b");
        yield* Fiber.interrupt(first);
        yield* Effect.scoped(reader.stage(16));
        const fs = yield* FileSystem.FileSystem;
        expect(
          (yield* fs.readDirectory(dir)).filter((name) =>
            name.endsWith(".partial")
          )
        ).toStrictEqual([]);
      })
  );

  it.effect(
    "evicts the least recently used idle archive rather than the oldest download",
    () =>
      Effect.gen(function* () {
        const { store, dir, output, file } = yield* fixture();
        const reader = yield* archives(store, dir, 8, valid);

        const use = Effect.fnUntraced(function* (instance: string) {
          const source = yield* reader.publish(
            { ...output, instance },
            file,
            quiet
          );

          const path = yield* Effect.scoped(reader.acquire(source, quiet));

          return { source, path };
        });

        const first = yield* use("first");
        const second = yield* use("second");
        yield* Effect.scoped(reader.acquire(first.source, quiet));
        yield* use("third");
        expect(yield* exists(first.path)).toBe(true);
        expect(yield* exists(second.path)).toBe(false);
      })
  );

  it.effect(
    "rejects damaged cache entries, partial streams, and incompatible native archives without exposing a file",
    () =>
      Effect.gen(function* () {
        const { file, host, output, dir, store } = yield* fixture();
        const fs = yield* FileSystem.FileSystem;
        const publisher = yield* host();
        const source = yield* publisher.publish(output, file, quiet);
        const path = yield* Effect.scoped(publisher.acquire(source, quiet));

        const unknown = yield* host({
          length: () => Effect.succeed(Number.NaN),
        });

        expect((yield* Effect.flip(unknown.probe(source))).reason).toBe(
          "access"
        );
        yield* fs.remove(path);
        expect(
          (yield* Effect.flip(Effect.scoped(publisher.acquire(source, quiet))))
            .reason
        ).toBe("integrity");
        yield* Effect.scoped(publisher.acquire(source, quiet));
        yield* write(path, "fake");
        const folder = `${dir}/archives`;
        yield* write(`${folder}/left.partial.smolmachine`, "pa");
        const reader = yield* host();
        expect((yield* Effect.flip(reader.acquire(source, quiet))).reason).toBe(
          "integrity"
        );
        expect(yield* fs.readDirectory(folder)).toStrictEqual([]);

        const cut = yield* host({
          read: () =>
            Stream.concat(
              Stream.succeed(Buffer.from("p")),
              Stream.fromEffect(interrupted)
            ),
        });

        expect((yield* Effect.flip(cut.acquire(source, quiet))).reason).toBe(
          "interrupted"
        );
        expect(yield* fs.readDirectory(folder)).toStrictEqual([]);

        const incompatible = yield* archives(store, dir, 4, {
          ...valid,
          validate: () =>
            Effect.fail(
              new TransferFailed({
                reason: "incompatible",
                message: "unknown format",
              })
            ),
        });

        expect(
          (yield* Effect.flip(incompatible.acquire(source, quiet))).reason
        ).toBe("incompatible");
        expect(yield* fs.readDirectory(folder)).toStrictEqual([]);
      })
  );
});
