import fsPromises from "node:fs/promises";

import { Effect, Stream } from "effect";
import { vi } from "vite-plus/test";

import type { Store } from "../../../src/platform/archives/store.ts";

export const space = Effect.fnUntraced(function* (
  dir: string,
  initial: number
) {
  const info = yield* Effect.promise(async () => await fsPromises.statfs(dir));

  const spy = yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(fsPromises, "statfs")),
    (mock) =>
      Effect.sync(() => {
        mock.mockRestore();
      })
  );

  const set = (bytes: number) => {
    info.bsize = 1;
    info.bavail = bytes;
    spy.mockResolvedValue(info);
  };

  set(initial);

  return set;
});

export const storage = () => {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Map<number, Uint8Array>>();

  const store: Store = {
    scope: "tenant",
    initiate: (instance) =>
      Effect.sync(() => {
        const id = `upload-${instance}`;
        uploads.set(id, new Map());

        return id;
      }),
    part: (_, id, part, chunk) =>
      Effect.sync(() => {
        uploads.get(id)?.set(part, chunk);

        return String(part);
      }),
    complete: (instance, id, tags) =>
      Effect.sync(() => {
        const parts = uploads.get(id);

        const chunks = tags.map((tag, at) => {
          const chunk = parts?.get(at + 1);

          if (chunk === undefined || tag !== String(at + 1)) {
            throw new Error("missing or out-of-order part");
          }

          return chunk;
        });

        objects.set(instance, Buffer.concat(chunks));
        uploads.delete(id);
      }),
    abort: (_, id) =>
      Effect.sync(() => {
        uploads.delete(id);
      }),
    abandoned: (instance) =>
      Effect.sync(() => {
        uploads.delete(`upload-${instance}`);

        return undefined;
      }),
    length: (instance) => Effect.sync(() => objects.get(instance)?.length),
    read: (instance) =>
      Stream.suspend(() =>
        Stream.succeed(objects.get(instance) ?? new Uint8Array())
      ),
    remove: (instance) =>
      Effect.sync(() => {
        objects.delete(instance);
      }),
  };

  return { store, objects, uploads };
};
