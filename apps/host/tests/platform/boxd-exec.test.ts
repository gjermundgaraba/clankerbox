import { randomBytes } from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { credentials, Server, ServerCredentials, status } from "@grpc/grpc-js";
import type { ServerDuplexStream } from "@grpc/grpc-js";
import { Deferred, Effect, Function, Stream } from "effect";
import { expect } from "vite-plus/test";

import { exec, ready } from "../../src/platform/boxd/exec.ts";
import type { Chunk } from "../../src/platform/boxd/exec.ts";
import { service } from "../../src/platform/boxd/protocol.ts";
import { connect, open } from "../../src/platform/boxd/wire.ts";

type Call = ServerDuplexStream<Chunk, Chunk>;

const serve = Effect.fnUntraced(function* (handle: (call: Call) => void) {
  const address = `unix:${yield* scratch}/rpc`;

  const server = yield* Effect.acquireRelease(
    Effect.sync(() => new Server()),
    (rpc) =>
      Effect.sync(() => {
        rpc.forceShutdown();
      })
  );

  server.addService(service, { Exec: handle });
  yield* Effect.callback<undefined, Error>((resume) => {
    server.bindAsync(address, ServerCredentials.createInsecure(), (error) => {
      resume(error === null ? Effect.undefined : Effect.fail(error));
    });
  });

  return open(yield* connect(address, credentials.createInsecure()));
});

const bytes = 8 * 1024 * 1024;

const echo = (call: Call) => {
  call.on("error", Function.constVoid);
  call.on("data", ({ data, stdin }: Chunk) => {
    if (stdin === true && data !== undefined && !call.write({ data })) {
      call.pause();
      call.once("drain", () => {
        call.resume();
      });
    }
  });
  call.on("end", () => {
    call.write({ isStderr: true, data: Buffer.from("outer stderr") });
    setTimeout(() => {
      call.write({ data: Buffer.of(0, 255) });
      call.write({ exitCode: 9 });
      call.end();
    }, 25);
  });
};

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "carries binary stdin past the RPC windows, then waits for the exit after EOF",
    () =>
      Effect.gen(function* () {
        const rpc = yield* serve(echo);
        const data = randomBytes(bytes);

        const task = yield* exec(rpc, "vm", {
          argv: ["cat"],
          input: Stream.make(data),
        });

        const chunks = yield* Stream.runCollect(task.output);
        expect(
          Buffer.concat(chunks).equals(Buffer.concat([data, Buffer.of(0, 255)]))
        ).toBe(true);
        expect(yield* task.exitCode).toBe(9);
      })
  );

  it.effect(
    "backpressures stdin on unread output and cancels without draining",
    () =>
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<undefined>();

        const rpc = yield* serve((call) => {
          call.once("cancelled", () => {
            Deferred.doneUnsafe(cancelled, Effect.undefined);
          });
          echo(call);
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            let sent = false;

            const input = Stream.make(new Uint8Array(bytes)).pipe(
              Stream.onEnd(
                Effect.sync(() => {
                  sent = true;
                })
              )
            );

            const task = yield* exec(rpc, "vm", { argv: ["cat"], input });
            const pull = yield* Stream.toPull(task.output);
            yield* pull;
            yield* Effect.sleep("250 millis");
            expect(sent).toBe(false);
          })
        );

        yield* Deferred.await(cancelled);
      })
  );

  it.effect(
    "rejects data followed by bare EOF or an exit followed by failed trailers",
    () =>
      Effect.gen(function* () {
        const rpc = yield* serve((call) => {
          call.on("data", ({ vmId }: Chunk) => {
            if (vmId === "missing") {
              call.write({ data: Buffer.of(1) });
              call.end();
            } else {
              call.write({ exitCode: 0 });
              call.emit("error", { code: status.UNAVAILABLE });
            }
          });
        });

        yield* Effect.flip(ready(rpc, "missing"));
        yield* Effect.flip(ready(rpc, "failed"));
      })
  );
});
