import { Effect, Semaphore } from "effect";

import { stateReadWait, timeoutFail } from "../../runtime.ts";
import { cache } from "./cache.ts";
import type { Validate } from "./cache.ts";
import { connect } from "./store.ts";
import type { ArchiveConfig, Store } from "./store.ts";
import { bounded, failure } from "./transfer.ts";
import type { Archive, Destination, Progress } from "./transfer.ts";
import { uploads } from "./uploads.ts";

export type { ArchiveConfig } from "./store.ts";

export type { Archive, Destination, Progress } from "./transfer.ts";

export const archives = Effect.fnUntraced(function* (
  store: Store,
  stateDir: string,
  cacheBytes: number,
  validate: Validate
) {
  const metadata = yield* Semaphore.make(8);
  const quick = timeoutFail(stateReadWait, () => failure("interrupted"));
  const slots = yield* Semaphore.make(2);
  const pending = yield* uploads(store, `${stateDir}/uploads`);

  const local = yield* cache(
    store,
    `${stateDir}/archives`,
    cacheBytes,
    validate,
    slots
  );

  const matches = (target: Destination) =>
    target.scope === store.scope
      ? Effect.void
      : Effect.fail(failure("incompatible"));

  const access = (target: Destination) =>
    matches(target).pipe(
      Effect.andThen(store.length(target.instance)),
      Effect.asVoid,
      metadata.withPermits(1),
      quick
    );

  const probe = Effect.fnUntraced(
    function* (source: Archive) {
      yield* matches(source);
      yield* local.check(source);
      const length = yield* store.length(source.instance);

      if (length === undefined) {
        return yield* failure("access");
      }

      if (length !== source.bytes) {
        return yield* failure("integrity");
      }
    },
    metadata.withPermits(1),
    quick
  );

  const publish = (output: Destination, path: string, progress: Progress) =>
    matches(output).pipe(
      Effect.andThen(validate(path)),
      Effect.andThen(pending.publish(output, path, progress)),
      slots.withPermits(1),
      bounded,
      Effect.ensuring(
        Effect.sync(() => {
          progress(undefined);
        })
      )
    );

  const acquire = (source: Archive, progress: Progress) =>
    matches(source).pipe(Effect.andThen(local.acquire(source, progress)));

  const remove = (target: Destination) =>
    matches(target).pipe(
      Effect.andThen(pending.remove(target)),
      metadata.withPermits(1),
      bounded
    );

  return { scope: store.scope, probe, access, publish, acquire, remove };
});

export const makeArchives = Effect.fnUntraced(function* (
  config: ArchiveConfig,
  stateDir: string,
  validate: Validate
) {
  return yield* archives(
    yield* connect(config),
    stateDir,
    config.cacheBytes,
    validate
  );
});

export type Archives = Effect.Success<ReturnType<typeof makeArchives>>;
