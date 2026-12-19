import fsPromises from "node:fs/promises";

import type { Transfer, TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Exit, FileSystem, Fiber, Option, Semaphore } from "effect";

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
  local: boolean;
}

interface Active {
  readonly hold: Holding;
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
  const isFile = "suffix" in format;
  const storage = isFile ? files(fs, dir, format) : format;
  const entries = yield* storage.inventory;

  const idle = new Map(
    entries
      .toSorted((a, b) => a.time - b.time)
      .map(({ key, bytes }) => [key, bytes])
  );

  const held = new Map<string, Active>();
  let staging = 0;
  let headroom = Infinity;

  const available = Effect.tryPromise({
    try: async () => {
      const { bavail, bsize } = await fsPromises.statfs(storage.dir);

      return bavail * bsize;
    },
    catch: () => failure("access"),
  });

  const peak = (source: S) =>
    source.bytes + (isFile ? 0 : storage.bytes(source));

  const checkFree = (bytes: number) =>
    Effect.flatMap(available, (free) =>
      free < bytes ? Effect.fail(failure("space")) : Effect.void
    );

  const release = (bytes: number, retained: number) => {
    staging -= bytes;
    headroom = staging === 0 ? Infinity : headroom + bytes - retained;
  };

  const reserve = Effect.fnUntraced(function* (
    bytes: number,
    temporary: number,
    mode: "probe" | "reserve"
  ) {
    let total = bytes;

    for (const { hold } of held.values()) {
      total += hold.bytes;
    }

    let reclaimable = 0;

    for (const size of idle.values()) {
      reclaimable += size;
    }

    let free = yield* available;
    const room = () => Math.min(free, headroom);

    if (total > budget || temporary > room() + reclaimable) {
      return yield* failure("space");
    }

    if (mode === "probe") {
      return;
    }

    for (const [key, size] of idle) {
      if (total + reclaimable <= budget && room() >= temporary) {
        break;
      }

      const before = room();
      yield* storage.remove(key);
      idle.delete(key);
      reclaimable -= size;
      const after = yield* available;
      headroom = Math.max(headroom, before + (after - free));
      free = after;
    }

    if (room() < temporary) {
      return yield* failure("space");
    }

    if (temporary > 0) {
      staging += temporary;
      headroom = room() - temporary;
    }
  });

  yield* reserve(0, 0, "reserve");

  const stage = Effect.fnUntraced(function* (estimate: number) {
    let bytes = estimate;
    yield* Effect.acquireRelease(
      lock.withPermit(reserve(0, bytes, "reserve")),
      () =>
        Effect.sync(() => {
          release(bytes, 0);
        })
    );

    return (actual: number) => {
      staging += actual - bytes;
      headroom += bytes - actual;
      bytes = actual;
    };
  });

  const check = (source: S) =>
    lock.withPermit(
      Effect.suspend(() => {
        const key = localName(source);

        return idle.has(key) || held.has(key)
          ? Effect.void
          : reserve(storage.bytes(source), peak(source), "probe");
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

  const phase = <A>(work: Effect.Effect<A, TransferFailed>) =>
    bounded(slots.withPermit(work));

  const load = (source: S, hold: Holding) => {
    const cached = hold.local;
    const key = localName(source);
    const tmp = `${storage.dir}/${key}.partial${isFile ? format.suffix : ""}`;

    const progress: Progress = (sample) => {
      hold.sample = sample;

      for (const notify of hold.listeners) {
        notify(sample);
      }
    };

    const receive = Effect.andThen(
      checkFree(peak(source)),
      download(source, tmp, progress)
    );

    const install = Effect.suspend(() => {
      hold.local = true;

      return storage.install(source, tmp);
    });

    const fetch = isFile
      ? phase(Effect.andThen(receive, install))
      : Effect.andThen(
          phase(receive),
          phase(Effect.andThen(checkFree(hold.bytes), install))
        );

    const work = cached ? phase(storage.reuse(source, progress)) : fetch;

    return work.pipe(
      Effect.onExit(
        Effect.fnUntraced(function* (exit) {
          progress(undefined);

          const discard = cached
            ? Option.exists(
                Exit.findErrorOption(exit),
                ({ reason }) =>
                  reason === "integrity" || reason === "incompatible"
              )
            : Exit.isFailure(exit);

          if (discard && hold.local) {
            yield* storage.remove(key);
            hold.local = false;
          }

          if (!cached) {
            yield* fs
              .remove(tmp, { force: true })
              .pipe(Effect.mapError(localError));
          }
        })
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (!cached) {
            release(peak(source), hold.local ? hold.bytes : 0);
          }
        })
      )
    );
  };

  const start = Effect.fnUntraced(function* (source: S) {
    const key = localName(source);
    const active = held.get(key);

    if (active) {
      const original = active.hold.source;

      if (
        original.sha256 !== source.sha256 ||
        original.bytes !== source.bytes ||
        original.compatibility !== source.compatibility
      ) {
        return yield* failure("integrity");
      }

      return active;
    }

    const cached = idle.has(key);
    const bytes = storage.bytes(source);

    if (!cached) {
      yield* reserve(bytes, peak(source), "reserve");
    }

    idle.delete(key);

    const hold: Holding = {
      source,
      bytes,
      local: cached,
      listeners: new Set(),
      sample: cached
        ? undefined
        : { phase: "download", done: 0, total: source.bytes },
    };

    const fiber = yield* Effect.forkIn(load(source, hold), scope, {
      startImmediately: true,
    });

    const entry = { hold, fiber };
    held.set(key, entry);

    return entry;
  });

  const acquire = Effect.fnUntraced(function* (source: S, progress: Progress) {
    const listener: Progress = (sample) => {
      progress(sample);
    };

    const active = yield* Effect.acquireRelease(
      lock.withPermit(
        start(source).pipe(
          Effect.tap(({ hold }) =>
            Effect.sync(() => {
              hold.listeners.add(listener);
              listener(hold.sample);
            })
          )
        )
      ),
      ({ hold, fiber }) =>
        lock.withPermit(
          Effect.gen(function* () {
            hold.listeners.delete(listener);

            if (hold.listeners.size === 0) {
              yield* Fiber.interrupt(fiber);
              const key = localName(source);
              held.delete(key);

              if (hold.local) {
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
