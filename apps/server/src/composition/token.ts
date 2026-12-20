import { mintToken, parseCallers } from "@clankerbox/serving/callers";
import {
  callerNameRefusal,
  describeFileError,
  Invalid,
} from "@gjermundgaraba/clankerbox-sdk";
import { Console, Effect, FileSystem, Redacted } from "effect";
import type { PlatformError } from "effect";
import { Argument, Command, Flag } from "effect/cli";

export const addCaller = (
  callers: string,
  name: string
): Effect.Effect<Redacted.Redacted, Invalid, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const misnamed = callerNameRefusal(name);

    if (misnamed !== undefined) {
      return yield* new Invalid({ message: misnamed });
    }

    const unreadable = (error: PlatformError.PlatformError) =>
      new Invalid({
        message: `couldn't read callers ${callers}: ${describeFileError(error)}`,
        file: callers,
      });

    const text = (yield* fs.exists(callers).pipe(Effect.mapError(unreadable)))
      ? yield* fs.readFileString(callers).pipe(Effect.mapError(unreadable))
      : "";

    const named = yield* parseCallers(callers, text);

    if (named.some((caller) => caller.name === name)) {
      return yield* new Invalid({
        message: `callers ${callers} already names ${name}: delete its line first to give it a new token`,
        file: callers,
      });
    }

    const { token, line } = mintToken("caller", name);
    const separator = text === "" || text.endsWith("\n") ? "" : "\n";

    yield* fs
      .writeFileString(callers, `${separator}${line}\n`, { flag: "a" })
      .pipe(
        Effect.mapError(
          (error) =>
            new Invalid({
              message: `couldn't write callers ${callers}: ${describeFileError(error)}`,
              file: callers,
            })
        )
      );

    return token;
  });

const add = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("A unique name for the caller.")
    ),
    callers: Flag.String("callers").pipe(
      Flag.withDescription(
        "Append the token hash to this callers file, creating it if absent."
      )
    ),
  },
  ({ name, callers }) =>
    Effect.gen(function* () {
      const secret = yield* addCaller(callers, name);
      yield* Console.log(Redacted.value(secret));
      yield* Console.error(
        `Added ${name} to ${callers}. Save the token in a private file. Restart the control plane to apply the change.`
      );
    }).pipe(Effect.catch((error) => Effect.die(error.message)))
).pipe(
  Command.withDescription(
    "Authorize a caller locally and print its token once."
  )
);

export const token = Command.make("token").pipe(
  Command.withDescription(
    "Provision caller credentials for the control plane."
  ),
  Command.withSubcommands([add])
);
