import { Data, Effect, Schema, Stream } from "effect";

import { argument as guestArgument } from "./guest-options.ts";
import { frameMetadata } from "./session-http.ts";
import { exchange } from "./session.ts";
import type { Session } from "./session.ts";

const limit = 16_384;

const argument = guestArgument.check(Schema.isNonEmpty());

const metadata = Schema.Struct({
  path: argument.check(Schema.isStartingWith("/")),
  user: Schema.optionalKey(argument),
});

type FileOptions = typeof metadata.Type;

const encode = Schema.encodeOption(Schema.fromJsonString(metadata));

const reason = Schema.Literals([
  "invalid",
  "user",
  "not-found",
  "permission",
  "not-file",
  "io",
]);

const validReason = Schema.is(reason);

/** A locally invalid request or a file failure confirmed by the guest. */
export class FileFailure extends Data.TaggedError("FileFailure")<{
  readonly direction: "upload" | "download";
  readonly path: string;
  readonly reason: typeof reason.Type;
}> {}

const lengthPrefix = (size: number) => {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(size);

  return prefix;
};

const open = Effect.fnUntraced(function* (
  session: Session,
  direction: FileFailure["direction"],
  options: FileOptions
) {
  const { path } = options;
  const request = frameMetadata(encode(options), limit);

  if (!request) {
    return yield* new FileFailure({ direction, path, reason: "invalid" });
  }

  const op = yield* session.open(direction);

  return yield* exchange(op, request, (detail) =>
    validReason(detail)
      ? new FileFailure({ direction, path, reason: detail })
      : undefined
  );
});

/**
 * Replace an absolute guest path with a private file only after the source
 * succeeds. A lost reply or interruption can mean the file was replaced.
 */
export const upload = Effect.fn("Client.upload")(function* <E, R>(
  session: Session,
  options: FileOptions & { readonly source: Stream.Stream<Uint8Array, E, R> }
) {
  const op = yield* open(session, "upload", options);

  const send = Stream.runForEach(
    options.source,
    Effect.fnUntraced(function* (bytes) {
      for (let offset = 0; offset < bytes.length; offset += limit) {
        const chunk = bytes.subarray(offset, offset + limit);
        yield* op.write(lengthPrefix(chunk.length));
        yield* op.write(chunk);
      }
    })
  );

  const confirmation = Stream.runForEach(op.output, op.interrupted);
  yield* Effect.raceFirst(send, Effect.andThen(confirmation, op.interrupted));
  yield* op.write(lengthPrefix(0));
  yield* op.end;

  return yield* confirmation;
}, Effect.scoped);

/** Stream a regular file at an absolute guest path. Drain the stream to confirm success. */
export const download = (session: Session, options: FileOptions) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const op = yield* open(session, "download", options);
      yield* op.end;

      return op.output;
    })
  );

/** Upload bytes already in memory, with the same replacement semantics as upload. */
export const writeFile = (
  session: Session,
  { data, ...options }: FileOptions & { readonly data: Uint8Array }
) => upload(session, { ...options, source: Stream.succeed(data) });

/** Collect the whole download in memory. */
export const readFile = (session: Session, options: FileOptions) =>
  Effect.map(
    Stream.runCollect(download(session, options)),
    (chunks): Uint8Array => Buffer.concat(chunks)
  );
