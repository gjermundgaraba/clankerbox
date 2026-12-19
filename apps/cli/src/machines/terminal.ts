import type { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import {
  followTerminal,
  inspectTerminal,
  runTerminal,
  sendTerminal,
  session,
  stopTerminal,
} from "@gjermundgaraba/clankerbox-sdk/node";
import type { Session } from "@gjermundgaraba/clankerbox-sdk/node";
import { Console, Effect, Match, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Base64 } from "effect/encoding";

import {
  clientFlags,
  Exited,
  LocalProcess,
  machineArgument,
} from "../command.ts";
import { loadConfig } from "../config.ts";
import { program, programFlags } from "./program.ts";

const machine = { config: clientFlags.config, machine: machineArgument };

const target = {
  ...machine,
  id: Argument.String("id").pipe(
    Argument.withDescription("The full terminal ID printed by terminal run.")
  ),
  user: Flag.String("user").pipe(
    Flag.withDescription("The account used for terminal run. Default: root."),
    Flag.optional
  ),
};

const reference = ({ id, user }: Command.Command.Config.Infer<typeof target>) =>
  Option.isSome(user) ? { id, user: user.value } : { id };

const withMachine = <R>(
  options: Command.Command.Config.Infer<typeof machine>,
  action: (
    link: Session
  ) => Effect.Effect<
    void,
    Invalid | Effect.Error<ReturnType<typeof runTerminal>>,
    R
  >
) =>
  Effect.gen(function* () {
    const config = yield* loadConfig(options.config);
    const link = yield* session(config.connection, options.machine);

    yield* action(link);
  }).pipe(
    Effect.scoped,
    Effect.catch((error) => {
      const reason = Match.value(error).pipe(
        Match.tag("TerminalFailure", (failure) => failure.reason),
        Match.tag("TerminalDispatchUnknown", ({ terminal: ref }) => {
          const account =
            ref.user === undefined
              ? ""
              : ` as user ${JSON.stringify(ref.user)}`;

          return `outcome unknown; don't rerun. Inspect or follow terminal ${ref.id}${account} on ${options.machine}`;
        }),
        Match.tag("OperationInterrupted", () => "outcome unknown"),
        Match.orElse((failure) => failure.message || failure._tag)
      );

      return Effect.andThen(
        Console.error(`clankerbox: terminal: ${reason}`),
        new Exited({ code: 1 })
      );
    })
  );

export const runTerminalCommand = Command.make(
  "run",
  {
    config: clientFlags.config,
    ...programFlags,
    keepAwake: Flag.Boolean("keep-awake").pipe(
      Flag.withDescription(
        "Hold the machine until this process exits, even after disconnect. A shell holds until it exits, not until its children exit. Force can revoke a hold without cancelling the command."
      ),
      Flag.withDefault(false)
    ),
  },
  (options) =>
    withMachine(options, (link) =>
      Effect.gen(function* () {
        const local = yield* LocalProcess;
        const command = yield* program(options, local.env);

        const { id } = yield* runTerminal(link, {
          ...command,
          keepAwake: options.keepAwake,
        });

        yield* Console.log(id);
      })
    )
).pipe(
  Command.withDescription(
    "Run a program in a detached terminal and print its ID. By default, take no hold.\n" +
      "With --keep-awake, inspect shows the launcher. A refused hold or bad cwd fails launch.\n" +
      "The ID confirms dispatch, not exec. Use follow to check for a diagnostic and exit 127 (not found) or 126 (other exec failure). The program can also exit with those codes.\n" +
      "Use an executable or a shebang. For bare shell text run sh script."
  )
);

const follow = Command.make(
  "follow",
  {
    ...target,
    after: Flag.Int("after").pipe(
      Flag.withDescription(
        "Byte offset to read from. Pass next from a previous result."
      ),
      Flag.withDefault(0)
    ),
    timeoutMs: Flag.Int("timeout-ms").pipe(
      Flag.withDescription(
        "Wait up to this many milliseconds for exit. By default return immediately."
      ),
      Flag.optional
    ),
    maxBytes: Flag.Int("max-bytes").pipe(
      Flag.withDescription(
        "Return at most this many of the newest bytes (1–65536)."
      ),
      Flag.optional
    ),
  },
  (options) =>
    withMachine(options, (link) =>
      Effect.gen(function* () {
        const { after, timeoutMs, maxBytes } = options;

        const result = yield* followTerminal(link, reference(options), {
          after,
          ...(Option.isSome(timeoutMs) ? { timeoutMs: timeoutMs.value } : {}),
          ...(Option.isSome(maxBytes) ? { maxBytes: maxBytes.value } : {}),
        });

        yield* Console.log(
          JSON.stringify({ ...result, data: Base64.encode(result.data) })
        );
      })
    )
).pipe(
  Command.withDescription(
    "Print a JSON tail with base64 data, byte offsets, skipped bytes and any exit."
  )
);

export const terminal = Command.make("terminal").pipe(
  Command.withDescription(
    "Run and control detached terminals on a running machine."
  ),
  Command.withSubcommands([
    runTerminalCommand,
    Command.make("inspect", target, (options) =>
      withMachine(options, (link) =>
        Effect.flatMap(inspectTerminal(link, reference(options)), (status) =>
          Console.log(JSON.stringify(status))
        )
      )
    ).pipe(
      Command.withDescription("Print the terminal's current status as JSON.")
    ),
    Command.make(
      "send",
      { ...target, text: Argument.String("text") },
      (options) =>
        withMachine(options, (link) =>
          sendTerminal(
            link,
            reference(options),
            new TextEncoder().encode(options.text)
          )
        )
    ).pipe(
      Command.withDescription("Send UTF-8 text without adding a newline.")
    ),
    follow,
    Command.make("stop", target, (options) =>
      withMachine(options, (link) => stopTerminal(link, reference(options)))
    ).pipe(
      Command.withDescription("Request a stop. Use follow to confirm exit.")
    ),
  ])
);
