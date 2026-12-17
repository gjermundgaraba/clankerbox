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
  const uploads = new Map<string, Uint8Array>();

  const store: Store = {
    scope: "tenant",
    initiate: (instance) =>
      Effect.sync(() => {
        const id = `upload-${instance}`;
        uploads.set(id, new Uint8Array());

        return id;
      }),
    part: (_, id, _part, chunk) =>
      Effect.sync(() => {
        uploads.set(id, chunk);

        return "etag";
      }),
    complete: (instance, id) =>
      Effect.sync(() => {
        objects.set(instance, uploads.get(id) ?? new Uint8Array());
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
