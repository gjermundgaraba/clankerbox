import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { loadConfig } from "./config.ts";
import type { HostConfig } from "./config.ts";
import { enroll as approve } from "./identity.ts";

export const enroll = <R>(
  run: (config: HostConfig) => Effect.Effect<never, never, R>
) =>
  Command.make(
    "join",
    {
      config: Flag.String("config").pipe(
        Flag.withDescription("The host's configuration file.")
      ),
    },
    ({ config }) =>
      Effect.gen(function* () {
        const settings = yield* loadConfig(config);
        yield* Console.log(yield* approve(settings));

        return yield* run(settings);
      }).pipe(Effect.catch((error) => Effect.die(error.message)))
  ).pipe(
    Command.withDescription(
      "Print the local approval command for this host and connect."
    )
  );
