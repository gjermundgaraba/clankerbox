import { describeFileError, Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { download, session, upload } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  Cause,
  Console,
  Effect,
  Exit,
  FileSystem,
  Match,
  Option,
  Path,
  PlatformError,
  Scope,
  Stream,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import {
  clientFlags,
  Exited,
  LocalProcess,
  machineArgument,
} from "./command.ts";
import { loadConfig } from "./config.ts";

const notFile = (file: string) =>
  new Invalid({ file, message: `${file}: expected a regular file` });

const read = Effect.fnUntraced(function* (local: string) {
  const fs = yield* FileSystem.FileSystem;

  if (local === "-" || (yield* fs.stat(local)).type !== "File") {
    return yield* notFile(local);
  }

  const input = yield* fs.open(local);
  const { type, size } = yield* input.stat;

  if (type !== "File") {
    return yield* notFile(local);
  }

  let remaining: bigint = size;

  return Stream.fromEffectRepeat(
    Effect.gen(function* () {
      const chunk = yield* input.readAlloc(64 * 1024);

      if (Option.isSome(chunk)) {
        remaining -= BigInt(chunk.value.length);

        return chunk.value;
      }

      if (remaining > 0n) {
        return yield* new Invalid({
          file: local,
          message: `${local}: file ended before its original size`,
        });
      }

      return yield* Cause.done();
    })
  );
});

const save = Effect.fnUntraced(function* (
  local: string,
  bytes: ReturnType<typeof download>
) {
  if (local === "-") {
    const { write } = yield* LocalProcess;

    return yield* Stream.runForEach(bytes, (chunk) => write("stdout", chunk));
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const existing = yield* fs
    .lstat(local)
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined)
    );

  if (existing && existing.type !== "File") {
    return yield* notFile(local);
  }

  const stage = `${path.dirname(local)}${path.sep}.clankerbox-${globalThis.crypto.randomUUID()}`;
  const open = fs.open(stage, { flag: "wx", mode: 0o600 });

  yield* Effect.scopedWith((writing) =>
    Effect.gen(function* () {
      const output = yield* Effect.acquireRelease(
        Scope.provide(open, writing),
        (_, exit) =>
          Exit.isFailure(exit) ? Effect.ignore(fs.remove(stage)) : Effect.void
      );

      yield* Stream.runForEach(bytes, (chunk) => output.writeAll(chunk));
    })
  );

  yield* fs.rename(stage, local);
});

const common = {
  config: clientFlags.config,
  user: Flag.String("user").pipe(
    Flag.withDescription("The machine account to read or write as."),
    Flag.optional
  ),
  machine: machineArgument,
};

const remote = Argument.String("remote").pipe(
  Argument.withDescription("Absolute path on the machine.")
);

const local = Argument.String("local");
const uploadArgs = { ...common, local, remote };

const transfer =
  (direction: "upload" | "download") =>
  (options: Command.Command.Config.Infer<typeof uploadArgs>) =>
    Effect.gen(function* () {
      const config = yield* loadConfig(options.config);

      const source =
        direction === "upload" ? yield* read(options.local) : undefined;

      const link = yield* session(config.connection, options.machine);

      const file = {
        path: options.remote,
        ...(Option.isSome(options.user) ? { user: options.user.value } : {}),
      };

      if (source) {
        return yield* upload(link, { ...file, source });
      }

      yield* save(options.local, download(link, file));
    }).pipe(
      Effect.scoped,
      Effect.catchDefect((defect) =>
        PlatformError.isPlatformError(defect)
          ? Effect.fail(defect)
          : Effect.die(defect)
      ),
      Effect.catch((error) => {
        const reason = Match.value(error).pipe(
          Match.tag(
            "FileFailure",
            (failure) => `${failure.path}: ${failure.reason}`
          ),
          Match.tag(
            "PlatformError",
            (failure) => `${options.local}: ${describeFileError(failure)}`
          ),
          Match.tag("OperationInterrupted", () => "outcome unknown"),
          Match.orElse((failure) => failure.message || failure._tag)
        );

        return Effect.andThen(
          Console.error(`clankerbox: ${direction}: ${reason}`),
          new Exited({ code: 1 })
        );
      })
    );

export const file = Command.make("file").pipe(
  Command.withDescription("Transfer a file to or from a running machine."),
  Command.withSubcommands([
    Command.make("upload", uploadArgs, transfer("upload")).pipe(
      Command.withDescription("Upload a regular file, not stdin.")
    ),
    Command.make(
      "download",
      { ...common, remote, local },
      transfer("download")
    ).pipe(
      Command.withDescription("Download to a file, or use - for raw stdout.")
    ),
  ])
);
