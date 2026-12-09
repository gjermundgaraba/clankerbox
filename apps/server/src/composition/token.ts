import {
  callerNameRefusal,
  describeFileError,
  Invalid,
  tokenRows,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Token } from "@gjermundgaraba/clankerbox-sdk";
import { mintToken, parseCallers } from "@gjermundgaraba/clankerbox-sdk/node";
import { Console, Effect, FileSystem, Option, Redacted } from "effect";
import type { PlatformError } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import * as Sqlite from "../platform/sqlite.ts";
import type { Store } from "../store.ts";
import { tokens } from "../tokens.ts";
import { loadConfig } from "./config.ts";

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

    const { token, line } = mintToken("host", name);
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

const stoppedStore = (config: string, made: "made if absent" | "must exist") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* loadConfig(config);
    const file = `${stateDir}/${Sqlite.databaseFile}`;

    if (
      made === "must exist" &&
      !(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return yield* new Invalid({
        message: `${file} doesn't exist, so ${config} names no control plane that has run or had a token added: check --config`,
      });
    }

    return yield* Sqlite.open({ stateDir }).pipe(
      Effect.catchTag("CannotStart", (error) =>
        Effect.fail(
          new Invalid({
            message:
              error.held === true
                ? `${error.message}: stop it first, as token add, list and revoke --config each need it stopped, or manage the running one with \`clankerbox token\``
                : error.message,
          })
        )
      )
    );
  });

const offline = (store: Store["Service"]) =>
  tokens(store, (name) => mintToken("caller", name));

export const addTokenOffline = (config: string, name: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const misnamed = callerNameRefusal(name);

      if (misnamed !== undefined) {
        return yield* new Invalid({ message: misnamed });
      }

      const store = yield* stoppedStore(config, "made if absent");

      return (yield* offline(store).add(name, undefined)).token;
    })
  );

export const listTokensOffline = (config: string) =>
  Effect.scoped(
    Effect.flatMap(
      stoppedStore(config, "must exist"),
      (store) => offline(store).list
    )
  );

export const revokeTokenOffline = (config: string, name: string) =>
  Effect.scoped(
    Effect.flatMap(stoppedStore(config, "must exist"), (store) =>
      offline(store).revoke(name)
    )
  );

const configFlag = Flag.String("config").pipe(
  Flag.withDescription(
    "The control plane's config, whose store holds its tokens. The control plane must be stopped."
  )
);

const printTokens = (listed: readonly Token[]) =>
  Effect.forEach(tokenRows(listed), (cells) => Console.log(cells.join("\t")), {
    discard: true,
  });

const list = Command.make("list", { config: configFlag }, ({ config }) =>
  Effect.gen(function* () {
    yield* printTokens(yield* listTokensOffline(config));
  }).pipe(Effect.catch((error) => Effect.die(error.message)))
).pipe(
  Command.withDescription(
    "List every token in a stopped control plane's store, revoked ones and who minted each included."
  )
);

const revoke = Command.make(
  "revoke",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("The name of the token to revoke.")
    ),
    config: configFlag,
  },
  ({ name, config }) =>
    Effect.gen(function* () {
      yield* printTokens([yield* revokeTokenOffline(config, name)]);
    }).pipe(Effect.catch((error) => Effect.die(error.message)))
).pipe(
  Command.withDescription(
    "Revoke a token in a stopped control plane's store, so it is refused once the control plane starts."
  )
);

const add = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription(
        "The caller's name: a person, laptop or provider."
      )
    ),
    config: Flag.String("config").pipe(
      Flag.withDescription(
        "The control plane's config: the token goes into its store. The control plane must be stopped."
      ),
      Flag.optional
    ),
    callers: Flag.String("callers").pipe(
      Flag.withDescription(
        "A host's callers file, made if absent: the token's hash is appended to it."
      ),
      Flag.optional
    ),
  },
  ({ name, config, callers }) =>
    Effect.gen(function* () {
      if (Option.isSome(config) === Option.isSome(callers)) {
        return yield* new Invalid({
          message:
            "give token add either --config, for a control plane's caller, or --callers, for a host's",
        });
      }

      if (Option.isSome(config)) {
        const token = yield* addTokenOffline(config.value, name);

        yield* Console.log(Redacted.value(token));

        return yield* Console.error(
          `added ${name} to the control plane ${config.value} configures. The token above is shown once: put it in a file the caller's config names as "token".`
        );
      }

      const file = Option.getOrThrow(callers);
      const token = yield* addCaller(file, name);

      yield* Console.log(Redacted.value(token));
      yield* Console.error(
        `added ${name} to ${file}. The token above is shown once: put it in a file the control plane's config names as this host's "token", and restart the host to take it.`
      );
    }).pipe(Effect.catch((error) => Effect.die(error.message)))
).pipe(
  Command.withDescription(
    "Mint a token, and print it once: for a control plane's caller into its store, or for a host into its callers file."
  )
);

export const token = Command.make("token").pipe(
  Command.withDescription(
    "Mint the tokens a control plane and its hosts take, and list and revoke a stopped control plane's."
  ),
  Command.withSubcommands([add, list, revoke])
);
