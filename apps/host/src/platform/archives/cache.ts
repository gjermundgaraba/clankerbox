import { statfs } from "node:fs/promises";

import type { Transfer, TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import {
  Effect,
  FileSystem,
  Fiber,
  Semaphore,
  Option,
  Stream,
  Clock,
} from "effect";

import type { Progress } from "../../runtime.ts";
import type { Store } from "./store.ts";
import { bounded, failure, localError, localName, verify } from "./transfer.ts";
import type { Archive } from "./transfer.ts";

interface Holding {
  readonly source: Archive;
  readonly listeners: Set<Progress>;
  readonly fiber: Fiber.Fiber<string, TransferFailed>;
  sample: Transfer | undefined;
}

export type Validate = (path: string) => Effect.Effect<void, TransferFailed>;

const inventory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  dir: string
) {
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  const files = [];

  for (const name of yield* fs.readDirectory(dir)) {
    const path = `${dir}/${name}`;

    if (name.endsWith(".partial.smolmachine")) {
      yield* fs.remove(path);
    } else if (/^[0-9a-f]{64}\.smolmachine$/u.test(name)) {
      const info = yield* fs.stat(path);
      files.push({
        path,
        bytes: Number(info.size),
        time: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      });
    }
  }

  return new Map(
    files
      .toSorted((a, b) => a.time - b.time)
      .map(({ path, bytes }) => [path, bytes])
  );
}, Effect.mapError(localError));

export const cache = Effect.fnUntraced(function* (
  store: Store,
  dir: string,
  budget: number,
  validate: Validate,
  slots: Semaphore.Semaphore
) {
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const idle = yield* inventory(fs, dir);
  const held = new Map<string, Holding>();
  const pathOf = (source: Archive) => `${dir}/${localName(source)}.smolmachine`;

  const required = Effect.fnUntraced(function* (bytes: number) {
    const { bavail, bsize } = yield* Effect.tryPromise({
      try: async () => await statfs(dir),
      catch: () => failure("access"),
    });

    let total = bytes;
    let pending = bytes;

    for (const hold of held.values()) {
      total += hold.source.bytes;

      if (hold.sample?.phase === "download") {
        pending += hold.source.bytes - hold.sample.done;
      }
    }

    if (total > budget) {
      return yield* failure("space");
    }

    let reclaimable = 0;

    for (const size of idle.values()) {
      reclaimable += size;
    }

    const reclaim = Math.max(
      total + reclaimable - budget,
      pending - bavail * bsize
    );

    if (reclaim > reclaimable) {
      return yield* failure("space");
    }

    return reclaim;
  });

  const evict = Effect.fnUntraced(function* (bytes: number) {
    let needed = yield* required(bytes);

    for (const [path, size] of idle) {
      if (needed <= 0) {
        break;
      }

      yield* fs.remove(path, { force: true }).pipe(Effect.mapError(localError));
      idle.delete(path);
      needed -= size;
    }
  });

  yield* evict(0);

  const check = (source: Archive) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        const path = pathOf(source);

        return idle.has(path) || held.has(path)
          ? Effect.void
          : Effect.asVoid(required(source.bytes));
      })
    );

  const load = Effect.fnUntraced(
    function* (source: Archive, cached: boolean, progress: Progress) {
      const path = pathOf(source);

      if (cached) {
        yield* verify(
          source,
          fs.stream(path).pipe(Stream.mapError(localError)),
          progress
        ).pipe(
          Effect.andThen(validate(path)),
          Effect.onError(() => Effect.ignore(fs.remove(path, { force: true })))
        );
        const now = (yield* Clock.currentTimeMillis) / 1000;
        yield* fs.utimes(path, now, now).pipe(Effect.mapError(localError));
      } else {
        const tmp = `${dir}/${localName(source)}.partial.smolmachine`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.ignore(fs.remove(tmp, { force: true }))
            );

            const file = yield* fs
              .open(tmp, { flag: "wx", mode: 0o600 })
              .pipe(Effect.mapError(localError));

            yield* verify(source, store.read(source.instance), progress, file);
            yield* validate(tmp);
            yield* fs.rename(tmp, path).pipe(Effect.mapError(localError));
          })
        );
      }

      return path;
    },
    slots.withPermits(1),
    bounded
  );

  const start = Effect.fnUntraced(function* (source: Archive) {
    const path = pathOf(source);
    const active = held.get(path);

    if (active) {
      if (
        active.source.sha256 !== source.sha256 ||
        active.source.bytes !== source.bytes
      ) {
        return yield* failure("integrity");
      }

      return active;
    }

    const cached = idle.has(path);

    if (!cached) {
      yield* evict(source.bytes);
    }

    idle.delete(path);

    const progress: Progress = (sample) => {
      const entry = held.get(path);

      if (!entry) {
        return;
      }

      entry.sample = sample;

      for (const notify of entry.listeners) {
        notify(sample);
      }
    };

    const fiber = yield* Effect.forkIn(
      load(source, cached, progress).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            progress(undefined);
          })
        )
      ),
      scope
    );

    const holding: Holding = {
      source,
      listeners: new Set(),
      fiber,
      sample: cached
        ? undefined
        : { phase: "download", done: 0, total: source.bytes },
    };

    held.set(path, holding);

    return holding;
  });

  const acquire = Effect.fnUntraced(function* (
    source: Archive,
    progress: Progress
  ) {
    const listener: Progress = (sample) => {
      progress(sample);
    };

    const active = yield* Effect.acquireRelease(
      lock.withPermits(1)(
        start(source).pipe(
          Effect.tap((hold) =>
            Effect.sync(() => {
              hold.listeners.add(listener);
              listener(hold.sample);
            })
          )
        )
      ),
      (hold) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            hold.listeners.delete(listener);

            if (hold.listeners.size === 0) {
              yield* Fiber.interrupt(hold.fiber);
              const path = pathOf(source);
              held.delete(path);
              yield* fs.stat(path).pipe(
                Effect.tap((info) =>
                  Effect.sync(() => idle.set(path, Number(info.size)))
                ),
                Effect.ignore
              );
            }
          })
        )
    );

    return yield* Fiber.join(active.fiber).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          progress(undefined);
        })
      )
    );
  });

  return { check, acquire };
});
