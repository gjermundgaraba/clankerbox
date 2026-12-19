import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect, Stream } from "effect";
import type { PlatformError, Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { lastLines } from "../runtime.ts";
import type { Command, Execution } from "../runtime.ts";

export const searchPath =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export const describe = (error: PlatformError.PlatformError): string =>
  `${error.reason._tag}: ${error.reason.method}${error.reason.description === undefined ? "" : `: ${error.reason.description}`}`;

export interface Ran {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export const failure = (what: string, ran: Ran): Internal =>
  new Internal({
    message: `${what} exited ${ran.exitCode}: ${lastLines(ran.stderr)}`,
  });

export const expect = (
  ran: Ran,
  what: string,
  ok: readonly number[] = [0]
): Effect.Effect<Ran, Internal> =>
  ok.includes(ran.exitCode)
    ? Effect.succeed(ran)
    : Effect.fail(failure(what, ran));

export const files = <A>(
  what: string,
  effect: Effect.Effect<A, PlatformError.PlatformError>
): Effect.Effect<A, Internal> =>
  Effect.mapError(
    effect,
    (error) => new Internal({ message: `${what}: ${describe(error)}` })
  );

export const cliIn = (
  env: Readonly<Record<string, string | undefined>>,
  { detached = true }: { readonly detached?: boolean } = {}
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const options = {
      env,
      extendEnv: false,
      detached,
      forceKillAfter: Duration.seconds(5),
    };

    const run = (
      file: string,
      args: readonly string[],
      what: string,
      extra?: Readonly<Record<string, string>>
    ) =>
      Effect.scoped(
        Effect.flatMap(
          spawner.spawn(
            ChildProcess.make(file, args, {
              ...options,
              env: { ...env, ...extra },
              stdin: "ignore",
            })
          ),
          (handle) =>
            Effect.all(
              {
                exitCode: handle.exitCode,
                stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
                stderr: Stream.mkString(Stream.decodeText(handle.stderr)),
              },
              { concurrency: "unbounded" }
            )
        )
      ).pipe(
        Effect.mapError(
          (error) => new Internal({ message: `${what}: ${describe(error)}` })
        )
      );

    const exec = (
      file: string,
      args: readonly string[],
      { input }: Command,
      what: string
    ): Effect.Effect<Execution, Internal, Scope.Scope> => {
      const failed = (error: PlatformError.PlatformError) =>
        new Internal({ message: `${what}: ${describe(error)}` });

      return Effect.map(
        Effect.mapError(
          spawner.spawn(
            ChildProcess.make(file, args, {
              ...options,
              stdin: input,
              stderr: "ignore",
            })
          ),
          failed
        ),
        (handle) => ({
          output: Stream.mapError(handle.stdout, failed),
          exitCode: Effect.mapError(handle.exitCode, failed),
        })
      );
    };

    return { run, exec };
  });
