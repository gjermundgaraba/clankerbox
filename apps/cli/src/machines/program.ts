import { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";
import { Argument, Flag } from "effect/cli";
import type { Command } from "effect/cli";

import { machineArgument } from "../command.ts";
import type { LocalProcess } from "../command.ts";

export const programFlags = {
  user: Flag.String("user").pipe(
    Flag.withDescription("The user to run it as. Default: root."),
    Flag.optional
  ),
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Working directory in the machine."),
    Flag.optional
  ),
  env: Flag.String("env").pipe(
    Flag.withMetavar("NAME[=VALUE]"),
    Flag.withDescription(
      "Set an environment variable; repeat for more. For secrets pass NAME alone to read its value from this environment, not the command line."
    ),
    Flag.atLeast(0)
  ),
  machine: machineArgument,
  program: Argument.String("program").pipe(
    Argument.withDescription("The program to run, after `--`.")
  ),
  args: Argument.String("args").pipe(
    Argument.withDescription("Its arguments."),
    Argument.variadic()
  ),
};

export const program = Effect.fnUntraced(function* (
  options: Command.Command.Config.Infer<typeof programFlags>,
  env: LocalProcess["Service"]["env"]
) {
  const pairs: Array<readonly [string, string]> = [];

  for (const text of options.env) {
    const at = text.indexOf("=");

    if (at === -1) {
      const value = env[text];

      if (!Object.hasOwn(env, text) || value === undefined) {
        return yield* new Invalid({
          message: "--env NAME requires a variable set in this environment",
        });
      }

      pairs.push([text, value]);
    } else {
      pairs.push([text.slice(0, at), text.slice(at + 1)]);
    }
  }

  return {
    argv: [options.program, ...options.args] as const,
    ...(Option.isNone(options.user) ? {} : { user: options.user.value }),
    ...(Option.isNone(options.cwd) ? {} : { cwd: options.cwd.value }),
    ...(pairs.length === 0 ? {} : { env: Object.fromEntries(pairs) }),
  };
});
