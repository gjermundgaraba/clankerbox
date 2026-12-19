import { Name, Port } from "@gjermundgaraba/clankerbox-sdk";
import type { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { session } from "@gjermundgaraba/clankerbox-sdk/node";
import type { Session } from "@gjermundgaraba/clankerbox-sdk/node";
import { Console, Context, Effect } from "effect";
import type { Scope } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { clientFlags, Exited, machineArgument, print } from "./command.ts";
import { loadConfig } from "./config.ts";

export class Forward extends Context.Service<
  Forward,
  (
    link: Session,
    guest: number,
    local: number
  ) => Effect.Effect<
    { readonly host: string; readonly port: number },
    Invalid,
    Scope.Scope
  >
>()("@gjermundgaraba/clankerbox/Forward") {}

export const forward = Command.make(
  "forward",
  {
    ...clientFlags,
    machine: machineArgument.pipe(Argument.withSchema(Name)),
    guest: Argument.Int("guestport").pipe(Argument.withSchema(Port)),
    local: Flag.Int("local").pipe(
      Flag.withSchema(Port),
      Flag.withDescription("Local port. Omit to let the OS choose one."),
      Flag.withDefault(0)
    ),
    json: clientFlags.json.pipe(
      Flag.withDescription("Print the listening address as {host, port}.")
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      const config = yield* loadConfig(flags.config);
      const link = yield* session(config.connection, flags.machine);
      const listen = yield* Forward;
      const address = yield* listen(link, flags.guest, flags.local);

      yield* print(
        flags.json,
        () => address,
        () => `${address.host}:${address.port}`
      );
      yield* link.closed;
    }).pipe(
      Effect.scoped,
      Effect.match({
        onFailure: (error) => error.message || error._tag,
        onSuccess: () => "machine session closed",
      }),
      Effect.flatMap((reason) =>
        Console.error(`clankerbox: forward: ${reason}`)
      ),
      Effect.andThen(new Exited({ code: 1 }))
    )
).pipe(
  Command.withDescription(
    "Forward a TCP port on the machine to 127.0.0.1 until Ctrl-C."
  )
);
