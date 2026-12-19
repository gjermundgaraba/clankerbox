import { Effect, FileSystem, Redacted, Schema, Semaphore } from "effect";

import type { Progress } from "../../runtime.ts";
import { CannotStart, stateReadWait, timeoutFail } from "../../runtime.ts";
import { cache } from "./cache.ts";
import type { Format } from "./storage.ts";
import { connect, httpsOrigin } from "./store.ts";
import type { Store } from "./store.ts";
import { bounded, failure } from "./transfer.ts";
import type { Archive, Destination } from "./transfer.ts";
import { uploads } from "./uploads.ts";

export type { Materialized } from "./storage.ts";

export type { Store } from "./store.ts";

export {
  bounded,
  cachedError,
  failure,
  hash,
  localError,
  localName,
} from "./transfer.ts";

export const ArchiveSettings = Schema.Struct({
  endpoint: Schema.String.check(
    Schema.makeFilter(
      (value: string) =>
        httpsOrigin(value) !== undefined ||
        "an HTTPS origin without a path or credentials"
    )
  ),
  region: Schema.NonEmptyString,
  bucket: Schema.NonEmptyString,
  cacheBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  accessKeyIdFile: Schema.NonEmptyString,
  secretAccessKeyFile: Schema.NonEmptyString,
});

export const archives = Effect.fnUntraced(function* <
  S extends Archive = Archive,
>(store: Store, stateDir: string, cacheBytes: number, format: Format<S>) {
  const metadata = yield* Semaphore.make(8);
  const quick = timeoutFail(stateReadWait, () => failure("interrupted"));
  const slots = yield* Semaphore.make(2);
  const pending = yield* uploads(store, `${stateDir}/uploads`);

  const local = yield* cache(
    store,
    `${stateDir}/archives`,
    cacheBytes,
    format,
    slots
  );

  const matches = (target: Destination) =>
    target.scope === store.scope
      ? Effect.void
      : Effect.fail(failure("incompatible"));

  const probe = Effect.fnUntraced(
    function* (source: S) {
      yield* matches(source);
      yield* local.check(source);
      const length = yield* store.length(source.instance);

      if (length === undefined || !Number.isSafeInteger(length) || length < 0) {
        return yield* failure("access");
      }

      if (length !== source.bytes) {
        return yield* failure("integrity");
      }
    },
    Semaphore.withPermit(metadata),
    quick
  );

  const publish = (output: Destination, path: string, progress: Progress) =>
    matches(output).pipe(
      Effect.andThen("suffix" in format ? format.validate(path) : Effect.void),
      Effect.andThen(pending.publish(output, path, progress)),
      Semaphore.withPermit(slots),
      timeoutFail("2 hours", () => failure("interrupted")),
      Effect.ensuring(
        Effect.sync(() => {
          progress(undefined);
        })
      )
    );

  const acquire = (source: S, progress: Progress) =>
    matches(source).pipe(Effect.andThen(local.acquire(source, progress)));

  const remove = (target: Destination) =>
    matches(target).pipe(
      Effect.andThen(pending.remove(target)),
      Semaphore.withPermit(metadata),
      bounded
    );

  return {
    scope: store.scope,
    stage: local.stage,
    probe,
    publish,
    acquire,
    remove,
  };
});

const refused = () =>
  new CannotStart({
    message:
      "Cannot read the archive credentials; supply nonempty access key ID and secret access key files",
  });

export const openArchives = Effect.fnUntraced(function* <
  S extends Archive = Archive,
>(settings: typeof ArchiveSettings.Type, stateDir: string, format: Format<S>) {
  const fs = yield* FileSystem.FileSystem;

  const credential = Effect.fnUntraced(function* (file: string) {
    const text = (yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(refused))).trim();

    if (!text) {
      return yield* refused();
    }

    return Redacted.make(text);
  });

  const { endpoint, region, bucket, cacheBytes } = settings;

  const store = yield* connect({
    endpoint,
    region,
    bucket,
    accessKeyId: yield* credential(settings.accessKeyIdFile),
    secretAccessKey: yield* credential(settings.secretAccessKeyFile),
  });

  return yield* archives(store, stateDir, cacheBytes, format);
});

export type Archives<S extends Archive = Archive> = Effect.Success<
  ReturnType<typeof archives<S>>
>;
