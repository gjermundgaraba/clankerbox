import { Effect, Layer, Redacted, Sink, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { callStalls } from "./call-stalls.ts";

export interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: unknown;
  readonly stdin: string | undefined;
  readonly detached: boolean;
}

export interface Reply {
  readonly exitCode?: number;
  readonly hangs?: boolean;
  readonly until?: Effect.Effect<void>;
  readonly stdout?: string;
  readonly stderr?: string;
}

const encoder = new TextEncoder();

export const handle = (
  exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>,
  stdout = "",
  stderr = ""
) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({
      _tag: "Exited" as const,
      code,
    })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(stdout)),
    stderr: Stream.make(encoder.encode(stderr)),
    all: Stream.make(encoder.encode(stdout + stderr)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

export const scripted = (reply: (call: Call) => Reply | undefined) => {
  const calls: Call[] = [];
  const stalls = callStalls();

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die("the runtime runs no pipelines");
      }

      const input = command.options.stdin;

      const stdin = Stream.isStream(input)
        ? yield* Stream.mkString(Stream.decodeText(input))
        : undefined;

      const call: Call = {
        file: command.command,
        args: command.args.map((arg) =>
          Redacted.isRedacted(arg) ? Redacted.value(arg) : arg
        ),
        env: command.options.env,
        stdin,
        detached: command.options.detached !== false,
      };

      const held = yield* stalls.next();

      yield* held("start");
      calls.push(call);

      const answer = reply(call) ?? {};
      const stdout = answer.stdout ?? "";
      const stderr = answer.stderr ?? "";

      return handle(
        answer.hangs === true
          ? Effect.never
          : Effect.as(
              Effect.andThen(answer.until ?? Effect.void, held("end")),
              ChildProcessSpawner.ExitCode(answer.exitCode ?? 0)
            ),
        stdout,
        stderr
      );
    })
  );

  return {
    calls,
    stall: stalls.stall,
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  };
};

export type Scripted = ReturnType<typeof scripted>;
