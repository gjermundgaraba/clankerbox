import { Effect, FileSystem, Redacted, Schema } from "effect";

import { describeFileError } from "./describe.ts";
import { Invalid } from "./errors.ts";
import { BuildScript, secretKind, tokenPrefix } from "./resources.ts";
import type { TokenKind } from "./resources.ts";

const validScript = Schema.is(BuildScript.fields.script);

/** Read one UTF-8 script from a regular file. */
export const readSetup = (
  path: string
): Effect.Effect<string, Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(path);

    if (info.type !== "File") {
      return yield* new Invalid({
        file: path,
        message: `expected a regular script file at ${path}`,
      });
    }

    const bytes = yield* fs.readFile(path);

    const invalid = new Invalid({
      file: path,
      message: `script ${path} must be UTF-8 text without NUL`,
    });

    const script = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => invalid,
    });

    if (!validScript(script)) {
      return yield* invalid;
    }

    return script;
  }).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(
        new Invalid({
          message: `couldn't read script ${path}: ${describeFileError(error)}`,
          file: path,
        })
      )
    )
  );

const heldAs = {
  hash: "a SHA-256, which a callers file keeps, not the token",
  caller: "a caller's token",
  host: "a host's token",
} as const;

/**
 * Reads a token file for `kind`'s hop, the token alone with any whitespace around it, as
 * `clankerbox-server token add` prints it. A SHA-256 in its place, or the other hop's token, is `Invalid`, saying so.
 */
export const readToken = (
  path: string,
  kind: TokenKind
): Effect.Effect<Redacted.Redacted, Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const text = yield* fs.readFileString(path).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `couldn't read token ${path}: ${describeFileError(error)}`,
            file: path,
          })
      )
    );

    const token = text.trim();
    const held = secretKind(token);

    if (held !== kind) {
      return yield* new Invalid({
        message: `token ${path} holds ${held === undefined ? "no token" : heldAs[held]}, where it needs ${heldAs[kind]}, ${tokenPrefix[kind]} and 64 lowercase hex digits as \`clankerbox-server token add\` prints`,
        file: path,
      });
    }

    return Redacted.make(token);
  });
