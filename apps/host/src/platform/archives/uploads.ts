import { createHash } from "node:crypto";

import { TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Schema, Stream } from "effect";

import type { Progress } from "../../runtime.ts";
import type { Store } from "./store.ts";
import type { Archive, Destination } from "./transfer.ts";
import { failure, localError, localName, verify } from "./transfer.ts";

const RecordSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ phase: Schema.Literal("initiating") }),
    Schema.Struct({
      phase: Schema.Literals(["parts", "completing"]),
      id: Schema.NonEmptyString,
    }),
  ])
);

const read = Schema.decodeUnknownEffect(RecordSchema);
const encode = Schema.encodeEffect(RecordSchema);
const chunkSize = 16 * 1024 * 1024;

// https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html
const maxArchiveBytes = 10_000 * chunkSize;

export const uploads = Effect.fnUntraced(function* (store: Store, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(dir, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(localError));
  const sync = Effect.scoped(Effect.flatMap(fs.open(dir), (file) => file.sync));
  const journal = (target: Destination) => `${dir}/${localName(target)}`;

  const record = Effect.fnUntraced(
    function* (path: string, state: typeof RecordSchema.Type) {
      const text = yield* encode(state).pipe(
        Effect.mapError(() => failure("integrity"))
      );

      const tmp = `${path}.next`;
      const file = yield* fs.open(tmp, { flag: "w", mode: 0o600 });
      yield* file.writeAll(new TextEncoder().encode(text));
      yield* file.sync;
      yield* fs.rename(tmp, path);
      yield* sync;
    },
    Effect.scoped,
    Effect.uninterruptible,
    Effect.mapError((error) =>
      error._tag === "TransferFailed" ? error : localError(error)
    )
  );

  const clear = (path: string) =>
    fs
      .remove(path)
      .pipe(
        Effect.andThen(sync),
        Effect.mapError(localError),
        Effect.uninterruptible
      );

  const publish = Effect.fnUntraced(function* (
    output: Destination,
    path: string,
    progress: Progress
  ) {
    const { instance } = output;
    const file = journal(output);

    if (yield* fs.exists(file).pipe(Effect.mapError(localError))) {
      return yield* failure("interrupted");
    }

    const bytes = Number(
      (yield* fs.stat(path).pipe(Effect.mapError(localError))).size
    );

    if (bytes > maxArchiveBytes) {
      return yield* new TransferFailed({
        reason: "incompatible",
        message: `Snapshot archive exceeds the multipart upload limit of ${maxArchiveBytes / 1024 ** 3} GiB. Reduce the snapshot size before publishing.`,
      });
    }

    const digest = createHash("sha256");
    let done = 0;

    const report = () => {
      progress({ phase: "upload", done, total: bytes });
    };

    report();
    yield* record(file, { phase: "initiating" });
    const id = yield* store.initiate(instance);
    yield* record(file, { phase: "parts", id });
    const tags: string[] = [];
    yield* fs.stream(path, { chunkSize }).pipe(
      Stream.mapError(localError),
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          digest.update(chunk);
          tags.push(yield* store.part(instance, id, tags.length + 1, chunk));
          done += chunk.byteLength;
          report();
        })
      )
    );

    if (done !== bytes) {
      return yield* failure("integrity");
    }

    yield* record(file, { phase: "completing", id });
    yield* store
      .complete(instance, id, tags)
      .pipe(
        Effect.catchTag("CompletionRefused", () =>
          Effect.andThen(
            record(file, { phase: "parts", id }),
            Effect.fail(failure("access"))
          )
        )
      );
    yield* clear(file);

    const archive: Archive = {
      instance,
      scope: output.scope,
      bytes,
      sha256: digest.digest("hex"),
    };

    yield* verify(archive, store.read(instance), progress);

    return archive;
  });

  const remove = Effect.fnUntraced(function* (target: Destination) {
    const file = journal(target);
    const { instance } = target;

    if (yield* fs.exists(file).pipe(Effect.mapError(localError))) {
      const pending = yield* fs.readFileString(file).pipe(
        Effect.flatMap(read),
        Effect.mapError(() => failure("access"))
      );

      switch (pending.phase) {
        case "initiating": {
          yield* store.abandoned(instance);
          break;
        }

        case "parts": {
          yield* store.abort(instance, pending.id);
          break;
        }

        case "completing": {
          if ((yield* store.length(instance)) === undefined) {
            return yield* failure("interrupted");
          }

          break;
        }
      }

      yield* clear(file);
    }

    yield* store.remove(instance);

    if ((yield* store.length(instance)) !== undefined) {
      return yield* failure("interrupted");
    }
  });

  return { publish, remove };
});
