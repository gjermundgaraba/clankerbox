import { Effect, Option } from "effect";
import { Argument, Flag } from "effect/cli";
import type { Command } from "effect/cli";

import { machineArgument } from "../command.ts";
import type { LocalProcess } from "../command.ts";
import { environment } from "../environment.ts";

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
  return {
    argv: [options.program, ...options.args] as const,
    ...(Option.isNone(options.user) ? {} : { user: options.user.value }),
    ...(Option.isNone(options.cwd) ? {} : { cwd: options.cwd.value }),
    ...(yield* environment(options.env, env, "assignments")),
  };
});
