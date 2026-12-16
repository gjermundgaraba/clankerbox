import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { callerToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { running } from "@gjermundgaraba/clankerbox-server/testing";
import {
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Runtime,
  Redacted,
  Schema,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { CliOutput } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestConsole } from "effect/testing";

import { dispatch } from "../src/clankerbox.ts";
import { ErrorDocument } from "../src/command.ts";
import { Environment, environmentOf } from "../src/machines/commands.ts";
import { Dial } from "../src/ssh.ts";

export const serverUrl = "https://cbx.test";

export const fakeSpawner = <A, E>(
  code: number,
  record: (command: ChildProcess.StandardCommand) => Effect.Effect<A, E>,
  output = ""
) => {
  const spawned: A[] = [];

  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command)) {
          return yield* Effect.die("the fake spawns single commands");
        }

        spawned.push(yield* record(command));

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(code),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.make(new TextEncoder().encode(output)),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }).pipe(Effect.orDie)
    )
  );

  return { spawned, layer };
};

export const writeConfig = (dir: string, url = serverUrl) =>
  Effect.gen(function* () {
    const file = path.join(dir, "config.json");

    yield* write(path.join(dir, "caller.token"), Redacted.value(callerToken));
    yield* write(file, JSON.stringify({ url, token: "caller.token" }));

    return file;
  });

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface CliOptions {
  readonly spawner?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdio?: Layer.Layer<Stdio.Stdio>;
}

export const testFirstBytesWithin = Duration.seconds(1);

export const capture = (stdin: Stream.Stream<Uint8Array> = Stream.empty) => {
  const printed: Uint8Array[] = [];

  const stdio = Stdio.layerTest({
    stdin,
    stdout: () =>
      Sink.forEachArray((chunks) =>
        Effect.sync(() => {
          printed.push(...chunks.map((chunk) => Buffer.from(chunk)));
        })
      ),
  });

  return { stdio, output: () => Buffer.concat(printed).toString() };
};

const dial = Layer.succeed(Dial, {
  open: (host, port) => NodeSocket.makeNet({ host, port }),
  firstBytesWithin: testFirstBytesWithin,
});

export const cli = (
  args: readonly string[],
  options?: CliOptions
): Effect.Effect<CliRun> => {
  const program = Effect.gen(function* () {
    const exit = yield* Effect.exit(dispatch(args));
    const stdout = yield* TestConsole.logLines;
    const stderr = yield* TestConsole.errorLines;

    let code = -1;

    Runtime.defaultTeardown(exit, (exitCode) => {
      code = exitCode;
    });

    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  });

  return program.pipe(
    Effect.provide(
      Layer.mergeAll(
        options?.spawner ?? Layer.empty,
        options?.stdio ?? Layer.empty
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.fresh(TestConsole.layer),
            CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
            dial,
            NodeHttpClient.layerNodeHttp,
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { ...options?.env } })
            ),
            Layer.succeed(Environment, environmentOf({ ...options?.env }))
          )
        )
      )
    )
  );
};

const JsonError = Schema.fromJsonString(
  Schema.Struct({ error: ErrorDocument })
);

const decodeJson = Schema.decodeUnknownSync(JsonError);

export const decodeJsonError = (text: string) =>
  decodeJson(text, { onExcessProperty: "error" });

export const sizes = [
  "--base",
  "ubuntu",
  "--runtime",
  "smolvm",
  "--size",
  "small",
];

export const setUp = (options?: Parameters<typeof running>[0]) =>
  Effect.gen(function* () {
    const served = yield* Effect.orDie(running(options));
    const config = yield* writeConfig(served.dir, served.url);
    const run = (args: readonly string[]) => cli([...args, "--config", config]);

    return { ...served, config, run };
  });
