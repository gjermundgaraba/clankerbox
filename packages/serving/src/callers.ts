import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import {
  callerNameRefusal,
  describeFileError,
  Invalid,
  secretKind,
  tokenPrefix,
} from "@gjermundgaraba/clankerbox-sdk";
import type { TokenKind } from "@gjermundgaraba/clankerbox-sdk";
import { Context, Effect, FileSystem, Redacted } from "effect";

export interface Caller {
  readonly name: string;
  readonly hash: Uint8Array;
}

const sha256Hex = /^[0-9a-f]{64}$/u;

export const hashToken = (token: string): Uint8Array =>
  createHash("sha256").update(token, "utf8").digest();

export const mintToken = (kind: TokenKind, name: string) => {
  const token = `${tokenPrefix[kind]}${randomBytes(32).toString("hex")}`;
  const hash = hashToken(token);

  return {
    token: Redacted.make(token),
    hash,
    line: `${name} ${Buffer.from(hash).toString("hex")}`,
  };
};

export const parseCallers = (
  path: string,
  text: string
): Effect.Effect<readonly Caller[], Invalid> =>
  Effect.gen(function* () {
    const callers: Caller[] = [];
    const lines = text.replaceAll("\r\n", "\n").split("\n");

    for (const [index, raw] of lines.entries()) {
      const line = raw.trim();

      if (line === "" || line.startsWith("#")) {
        continue;
      }

      const refuse = (why: string) =>
        new Invalid({
          message: `callers ${path}, line ${index + 1}: ${why}`,
          file: path,
        });

      const [name, hash, ...rest] = line.split(/\s+/u);

      if (name === undefined || hash === undefined || rest.length > 0) {
        return yield* refuse(
          "each line is `<name> <sha256 of the token, hex>`: make one with `clankerbox-server token add <name>`"
        );
      }

      const misnamed = callerNameRefusal(name);

      if (misnamed !== undefined) {
        return yield* refuse(misnamed);
      }

      if (secretKind(hash) === "caller" || secretKind(hash) === "host") {
        return yield* refuse(
          `${name}'s line holds a token, not its SHA-256; the file holds each token's SHA-256, never the token: make the line with \`clankerbox-server token add <name> --callers\``
        );
      }

      if (!sha256Hex.test(hash)) {
        return yield* refuse(
          `${name}'s hash is not 64 lowercase hex digits; the file holds each token's SHA-256, never the token`
        );
      }

      if (callers.some((caller) => caller.name === name)) {
        return yield* refuse(`${name} is named twice`);
      }

      const bytes = Buffer.from(hash, "hex");

      if (callers.some((caller) => Buffer.compare(caller.hash, bytes) === 0)) {
        return yield* refuse(`${name}'s hash is another caller's too`);
      }

      callers.push({ name, hash: bytes });
    }

    return callers;
  });

export const readCallers = (
  path: string
): Effect.Effect<readonly Caller[], Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const text = yield* fs.readFileString(path).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `couldn't read callers ${path}: ${describeFileError(error)}`,
            file: path,
          })
      )
    );

    const callers = yield* parseCallers(path, text);

    if (callers.length === 0) {
      return yield* new Invalid({
        message: `callers ${path} names no caller, so it would refuse everyone: add one with \`clankerbox-server token add <name>\``,
        file: path,
      });
    }

    return callers;
  });

export const callerInConstantTime = (
  callers: readonly Caller[],
  token: string
): Caller | undefined => {
  const presented = hashToken(token);
  let found: Caller | undefined;

  for (const caller of callers) {
    if (timingSafeEqual(presented, caller.hash) && found === undefined) {
      found = caller;
    }
  }

  return found;
};

export const CurrentCaller = Context.Reference<Caller | undefined>(
  "@clankerbox/serving/callers/CurrentCaller",
  { defaultValue: () => undefined }
);
