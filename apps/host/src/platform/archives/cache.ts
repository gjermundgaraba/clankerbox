import { statfs } from "node:fs/promises";

import type { Transfer, TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Exit, FileSystem, Fiber, Semaphore } from "effect";

import type { Progress } from "../../runtime.ts";
import { files } from "./storage.ts";
import type { Format } from "./storage.ts";
import type { Store } from "./store.ts";
import { bounded, failure, localError, localName, verify } from "./transfer.ts";
import type { Archive } from "./transfer.ts";

interface Source extends Archive {
  readonly compatibility?: string;
}

interface Holding {
  readonly source: Source;
  readonly bytes: number;
  readonly listeners: Set<Progress>;
  sample: Transfer | undefined;
  ready: boolean;
}

interface Active extends Holding {
  readonly fiber: Fiber.Fiber<string, TransferFailed>;
}

export const cache = Effect.fnUntraced(function* <S extends Source>(
  store: Store,
  dir: string,
  budget: number,
  format: Format<S>,
  slots: Semaphore.Semaphore
) {
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const storage = "suffix" in format ? files(fs, dir, format) : format;
  const entries = yield* storage.inventory;

  const idle = new Map(
    entries
      .toSorted((a, b) => a.time - b.time)
      .map(({ key, bytes }) => [key, bytes])
  );

  const held = new Map<string, Active>();
  let staged = 0;

  const available = Effect.tryPromise({
    try: async () => {
      const { bavail, bsize } = await statfs(storage.dir);

      return bavail * bsize;
    },
    catch: () => failure("access"),
  });

  const expanded = (bytes: number) => ("suffix" in format ? 0 : bytes);

  const pending = () => {
    let bytes = staged;

    for (const hold of held.values()) {
      if (hold.sample?.phase === "download") {
        bytes += hold.source.bytes - hold.sample.done + expanded(hold.bytes);
      }
    }

    return bytes;
  };

  const checkFree = Effect.gen(function* () {
    if ((yield* available) < pending()) {
      return yield* failure("space");
    }
  });

  const reserve = Effect.fnUntraced(function* (
    bytes: number,
    staging: number,
    mode: "probe" | "reserve"
  ) {
    let total = bytes;

    for (const hold of held.values()) {
      total += hold.bytes;
    }

    let reclaimable = 0;

    for (const size of idle.values()) {
      reclaimable += size;
    }

    let free = yield* available;
    const needed = pending() + staging;

    if (total > budget || needed > free + reclaimable) {
      return yield* failure("space");
    }

    if (mode === "probe") {
      return;
    }

    for (const [key, size] of idle) {
      if (total + reclaimable <= budget && free >= needed) {
        break;
      }

      yield* storage.remove(key);
      idle.delete(key);
      reclaimable -= size;

      if (free < needed) {
        free = yield* available;
      }
    }

    if (free < needed) {
      return yield* failure("space");
    }
  });

  yield* reserve(0, 0, "reserve");

  const stage = (bytes: number) =>
    Effect.acquireRelease(
      lock.withPermits(1)(
        Effect.gen(function* () {
          yield* reserve(0, bytes, "reserve");
          staged += bytes;
        })
      ),
      () =>
        Effect.sync(() => {
          staged -= bytes;
        })
    );

  const cold = (source: S, mode: "probe" | "reserve") => {
    const bytes = storage.bytes(source);

    return reserve(bytes, source.bytes + expanded(bytes), mode);
  };

  const check = (source: S) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        const key = localName(source);

        return idle.has(key) || held.has(key)
          ? Effect.void
          : cold(source, "probe");
      })
    );

  const download = Effect.fnUntraced(function* (
    source: S,
    tmp: string,
    progress: Progress
  ) {
    const file = yield* fs
      .open(tmp, { flag: "wx", mode: 0o600 })
      .pipe(Effect.mapError(localError));

    yield* verify(source, store.read(source.instance), progress, file);
  }, Effect.scoped);

  const load = Effect.fnUntraced(
    function* (source: S, cached: boolean, tmp: string, progress: Progress) {
      if (cached) {
        return yield* storage.reuse(source, progress);
      }

      yield* checkFree;
      yield* download(source, tmp, progress);

      if (!("suffix" in format)) {
        yield* checkFree;
      }

      return yield* storage.install(source, tmp);
    },
    slots.withPermits(1),
    bounded
  );

  const start = Effect.fnUntraced(function* (source: S) {
    const key = localName(source);
    const active = held.get(key);

    if (active) {
      if (
        active.source.sha256 !== source.sha256 ||
        active.source.bytes !== source.bytes ||
        active.source.compatibility !== source.compatibility
      ) {
        return yield* failure("integrity");
      }

      return active;
    }

    const cached = idle.has(key);

    if (!cached) {
      yield* cold(source, "reserve");
    }

    idle.delete(key);

    const progress: Progress = (sample) => {
      const entry = held.get(key);

      if (!entry) {
        return;
      }

      entry.sample = sample;

      for (const notify of entry.listeners) {
        notify(sample);
      }
    };

    const tmp = `${storage.dir}/${key}.partial${"suffix" in format ? format.suffix : ""}`;

    const fiber = yield* Effect.forkIn(
      load(source, cached, tmp, progress).pipe(
        Effect.onExit(
          Effect.fnUntraced(function* (exit) {
            progress(undefined);
            const entry = held.get(key);

            if (entry) {
              entry.ready = Exit.isSuccess(exit);
            }

            if (Exit.isFailure(exit)) {
              yield* storage.remove(key);
            }

            if (!cached) {
              yield* fs
                .remove(tmp, { force: true })
                .pipe(Effect.mapError(localError));
            }
          })
        )
      ),
      scope
    );

    const holding: Active = {
      source,
      bytes: storage.bytes(source),
      ready: cached,
      listeners: new Set(),
      fiber,
      sample: cached
        ? undefined
        : { phase: "download", done: 0, total: source.bytes },
    };

    held.set(key, holding);

    return holding;
  });

  const acquire = Effect.fnUntraced(function* (source: S, progress: Progress) {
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
              const key = localName(source);
              held.delete(key);

              if (hold.ready) {
                idle.set(key, hold.bytes);
              }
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

  return { check, acquire, stage };
});
