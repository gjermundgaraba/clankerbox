import { createHash } from "node:crypto";

import { TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Stream } from "effect";
import type { FileSystem, PlatformError } from "effect";

import type { Progress } from "../../runtime.ts";
import { timeoutFail } from "../../runtime.ts";

export interface Destination {
  readonly instance: string;
  readonly scope: string;
}

export interface Archive extends Destination {
  readonly bytes: number;
  readonly sha256: string;
}

export const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export const localName = ({ scope, instance }: Destination) =>
  hash(`${scope}:${instance}`);

const failures = {
  access: "Cannot access snapshot storage",
  incompatible: "Snapshot belongs to a different storage scope",
  space: "Not enough staging space for the snapshot",
  interrupted: "Snapshot transfer was interrupted",
  integrity: "Snapshot archive does not match the published bytes",
};

export const failure = (reason: TransferFailed["reason"]) =>
  new TransferFailed({ reason, message: failures[reason] });

export const localError = (error: { readonly message: string }) =>
  failure(
    /ENOSPC|EDQUOT|no space left|disk full/iu.test(error.message)
      ? "space"
      : "access"
  );

export const cachedError = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" ? failure("integrity") : localError(error);

export const bounded = timeoutFail("1 hour", () => failure("interrupted"));

export const verify = Effect.fnUntraced(function* (
  source: Archive,
  stream: Stream.Stream<Uint8Array, TransferFailed>,
  progress: Progress,
  file?: FileSystem.File
) {
  const digest = createHash("sha256");
  const phase = file === undefined ? "verify" : "download";
  let done = 0;

  const report = () => {
    progress({ phase, done, total: source.bytes });
  };

  report();
  yield* Stream.runForEach(
    stream,
    Effect.fnUntraced(function* (chunk) {
      done += chunk.byteLength;

      if (done > source.bytes) {
        return yield* failure("integrity");
      }

      digest.update(chunk);

      if (file !== undefined) {
        yield* file.writeAll(chunk).pipe(Effect.mapError(localError));
      }

      report();
    })
  );

  if (done !== source.bytes || digest.digest("hex") !== source.sha256) {
    return yield* failure("integrity");
  }
});
