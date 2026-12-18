import { Duplex } from "node:stream";

import * as NodeStream from "@effect/platform-node/NodeStream";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { status as grpcStatus } from "@grpc/grpc-js";
import type { ClientDuplexStream, StatusObject } from "@grpc/grpc-js";
import { Deferred, Effect, Exit, Fiber, Queue, Stream } from "effect";
import type { Cause, Scope } from "effect";

import type { Command, Execution } from "../../runtime.ts";

export interface Chunk {
  readonly data?: Uint8Array;
  readonly stdin?: boolean;
  readonly tty?: boolean;
  readonly command?: string;
  readonly vmId?: string;
  readonly exitCode?: number;
  readonly isStderr?: boolean;
}

export type Open = () => ClientDuplexStream<Chunk, Chunk>;

const failed = () => new Internal({ message: "Boxd Exec did not complete" });

const quoted = (word: string): string =>
  `'${word.replaceAll("'", String.raw`'\''`)}'`;

const frameBytes = 16 * 1024;

const frames = function* (bytes: Uint8Array): Generator<Chunk> {
  for (let i = 0; i < bytes.length; i += frameBytes) {
    yield { stdin: true, data: bytes.subarray(i, i + frameBytes) };
  }
};

export const exec = Effect.fnUntraced(function* (
  open: Open,
  vmId: string,
  { argv, input }: Command
): Effect.fn.Return<Execution, Internal, Scope.Scope> {
  const status = yield* Deferred.make<undefined, Internal>();

  const call = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const rpc = open();
        rpc.on("error", () => {
          Deferred.doneUnsafe(status, Effect.fail(failed()));
        });
        rpc.once("status", ({ code }: StatusObject) => {
          Deferred.doneUnsafe(
            status,
            code === grpcStatus.OK ? Effect.undefined : Effect.fail(failed())
          );
        });

        if (!(rpc instanceof Duplex)) {
          rpc.cancel();
          throw failed();
        }

        rpc.read(0);

        return rpc;
      },
      catch: failed,
    }),
    (rpc) =>
      Effect.sync(() => {
        rpc.cancel();
      })
  );

  const command = `set -- ${argv.map(quoted).join(" ")}; if [ "$(id -u)" = 0 ]; then exec "$@"; else exec sudo -n -- "$@"; fi`;

  const messages = Stream.concat(
    Stream.make({ vmId, command, tty: false }),
    Stream.flatMap(input, (bytes) =>
      Stream.fromIterable(frames(bytes), { chunkSize: 1 })
    )
  ).pipe(
    NodeStream.pipeThroughDuplex<Chunk, Internal>({
      evaluate: () => call,
      onError: failed,
      chunkSize: 1,
    })
  );

  const stdout = yield* Queue.bounded<Uint8Array, Internal | Cause.Done>(1);
  let exit: number | undefined;

  const reader = yield* Stream.runForEach(
    messages,
    ({ data, isStderr, exitCode }) => {
      if (exit !== undefined) {
        return Effect.fail(failed());
      }

      // Why: Proto3 also supplies a zero exit_code on every data frame.
      if (data === undefined || data.length === 0) {
        exit = exitCode ?? 0;

        return Effect.void;
      }

      return isStderr === true ? Effect.void : Queue.offer(stdout, data);
    }
  ).pipe(
    Effect.andThen(Deferred.await(status)),
    Effect.andThen(() =>
      exit === undefined ? Effect.fail(failed()) : Effect.succeed(exit)
    ),
    Effect.onExit((result) =>
      Exit.isSuccess(result)
        ? Queue.end(stdout)
        : Queue.failCause(stdout, result.cause)
    ),
    Effect.forkScoped
  );

  return { output: Stream.fromQueue(stdout), exitCode: Fiber.join(reader) };
});

export const ready = Effect.fnUntraced(function* (open: Open, vmId: string) {
  const { output, exitCode } = yield* exec(open, vmId, {
    argv: ["true"],
    input: Stream.empty,
  });

  yield* Stream.runDrain(output);

  if ((yield* exitCode) !== 0) {
    return yield* failed();
  }
}, Effect.scoped);
