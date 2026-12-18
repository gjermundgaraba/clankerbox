import {
  endTimeout,
  Invalid,
  replyTimeout,
  Unavailable,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  exec as execInSession,
  session,
} from "@gjermundgaraba/clankerbox-sdk/node";
import type { ExecStatus } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  Console,
  Context,
  Duration,
  Effect,
  Exit,
  Match,
  Option,
  Stdio,
} from "effect";
import type { PlatformError } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Base64 } from "effect/encoding";

import {
  clientFlags,
  Exited,
  fail,
  machineArgument,
  parsed,
} from "../command.ts";
import { loadConfig } from "../config.ts";
import { parseSeconds } from "../units.ts";

export class ExecProcess extends Context.Service<
  ExecProcess,
  {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly write: (
      stream: "stdout" | "stderr",
      chunk: string | Uint8Array
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("@gjermundgaraba/clankerbox/ExecProcess") {}

const environment = Effect.fnUntraced(function* (
  texts: readonly string[],
  env: ExecProcess["Service"]["env"]
) {
  const pairs: Array<readonly [string, string]> = [];

  for (const text of texts) {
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

  return pairs.length === 0 ? undefined : Object.fromEntries(pairs);
});

const timedOutExitCode = 124;

const exitCode = (status: ExecStatus) =>
  Match.value(status).pipe(
    Match.tagsExhaustive({
      Exited: ({ code }) => code,
      Signaled: ({ signal }) => 128 + signal,
      TimedOut: () => timedOutExitCode,
      NotStarted: () => 1,
    })
  );

const flags = {
  ...clientFlags,
  json: clientFlags.json.pipe(
    Flag.withDescription(
      "Print one JSON line per base64 stdout or stderr chunk, then the final status or error."
    )
  ),
  timeout: Flag.String("timeout").pipe(
    Flag.withMetavar("DURATION"),
    Flag.withDescription(
      `End the command after this long, such as 90s or 30m. A timeout exits ${timedOutExitCode}. No limit by default.`
    ),
    Flag.optional
  ),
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
  stdin: Flag.Boolean("stdin").pipe(
    Flag.withDescription(
      "Stream stdin to the command. Otherwise send EOF immediately."
    ),
    Flag.withDefault(false)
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

const execute = Effect.fnUntraced(function* (
  options: Command.Command.Config.Infer<typeof flags>,
  local: ExecProcess["Service"],
  limit: Option.Option<number>
) {
  const { machine: id, json } = options;
  const env = yield* environment(options.env, local.env);
  const config = yield* loadConfig(options.config);

  const unavailable = ({ _tag }: { readonly _tag: string }) => {
    const readOnly =
      _tag === "SessionClosed" ||
      _tag === "SessionBusy" ||
      _tag === "OperationRefused";

    return new Unavailable({
      message: readOnly
        ? `the command could not start (${_tag})`
        : `exec failed (${_tag}); the command's outcome is unknown`,
      action: "exec",
      id,
      readOnly,
    });
  };

  const link = yield* session(config.connection, id).pipe(
    Effect.catchTag("SessionClosed", unavailable)
  );

  const stdio = yield* Stdio.Stdio;

  const output = (_tag: "Stdout" | "Stderr") => (bytes: Uint8Array) =>
    json
      ? local.write(
          "stdout",
          `${JSON.stringify({ _tag, data: Base64.encode(bytes) })}\n`
        )
      : local.write(_tag === "Stdout" ? "stdout" : "stderr", bytes);

  return yield* execInSession(link, {
    argv: [options.program, ...options.args],
    ...(Option.isNone(options.user) ? {} : { user: options.user.value }),
    ...(Option.isNone(options.cwd) ? {} : { cwd: options.cwd.value }),
    ...(env === undefined ? {} : { env }),
    ...(Option.isNone(limit) ? {} : { timeoutSeconds: limit.value }),
    ...(options.stdin ? { stdin: stdio.stdin } : {}),
    stdout: output("Stdout"),
    stderr: output("Stderr"),
  }).pipe(Effect.mapError(unavailable), Effect.exit, Effect.timed);
}, Effect.scoped);

const finish = Effect.fnUntraced(function* (
  status: ExecStatus,
  json: boolean,
  local: ExecProcess["Service"]
) {
  if (json) {
    yield* local
      .write("stdout", `${JSON.stringify(status)}\n`)
      .pipe(
        Effect.mapError(
          () => new Invalid({ message: "couldn't write the command status" })
        )
      );
  } else if (status._tag === "NotStarted") {
    yield* Console.error(`clankerbox: command not started: ${status.reason}`);
  } else if (status._tag === "TimedOut" && !status.confirmed) {
    yield* Console.error("clankerbox: the command timed out and may still run");
  }

  return exitCode(status);
});

export const exec = Command.make("exec", flags, (options) =>
  Effect.gen(function* () {
    const local = yield* ExecProcess;

    const report = fail(options.json, (text) =>
      Effect.ignore(local.write("stdout", `${text}\n`))
    );

    const limit = yield* parsed(
      options.timeout,
      "--timeout",
      parseSeconds
    ).pipe(Effect.catch(report));

    const [elapsed, result] = yield* execute(options, local, limit).pipe(
      Effect.catch((error) =>
        Effect.succeed([Duration.zero, Exit.fail(error)] as const)
      )
    );

    const reply = result.pipe(
      Effect.flatMap((status: ExecStatus) =>
        finish(status, options.json, local)
      ),
      Effect.catch(report)
    );

    const code = yield* options.json && Option.isSome(limit)
      ? Effect.timeoutOrElse(reply, {
          duration: Duration.subtract(
            Duration.sum(
              Duration.seconds(limit.value),
              Duration.sum(endTimeout, replyTimeout)
            ),
            elapsed
          ),
          orElse: () => Effect.succeed(1),
        })
      : reply;

    if (code !== 0) {
      return yield* new Exited({ code });
    }
  })
).pipe(
  Command.withDescription(
    "Run a command without a terminal on a running machine. Stream stdout and stderr separately and exit with the command's code, or 128 plus its signal."
  )
);
