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
import { Console, Duration, Effect, Exit, Match, Option, Stdio } from "effect";
import { Command, Flag } from "effect/cli";
import { Base64 } from "effect/encoding";

import { clientFlags, Exited, LocalProcess, fail, parsed } from "../command.ts";
import { loadConfig } from "../config.ts";
import { parseSeconds } from "../units.ts";
import { program, programFlags } from "./program.ts";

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
  stdin: Flag.Boolean("stdin").pipe(
    Flag.withDescription(
      "Stream stdin to the command. Otherwise send EOF immediately."
    ),
    Flag.withDefault(false)
  ),
  ...programFlags,
};

const execute = Effect.fnUntraced(function* (
  options: Command.Command.Config.Infer<typeof flags>,
  local: LocalProcess["Service"],
  limit: Option.Option<number>
) {
  const { machine: id, json } = options;
  const command = yield* program(options, local.env);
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
    ...command,
    ...(Option.isNone(limit) ? {} : { timeoutSeconds: limit.value }),
    ...(options.stdin ? { stdin: stdio.stdin } : {}),
    stdout: output("Stdout"),
    stderr: output("Stderr"),
  }).pipe(Effect.mapError(unavailable), Effect.exit, Effect.timed);
}, Effect.scoped);

const finish = Effect.fnUntraced(function* (
  status: ExecStatus,
  json: boolean,
  local: LocalProcess["Service"]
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
    const local = yield* LocalProcess;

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
