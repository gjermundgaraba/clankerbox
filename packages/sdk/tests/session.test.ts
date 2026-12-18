import { constants, performServerHandshake } from "node:http2";
import { duplexPair } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { expect } from "vite-plus/test";

import { session } from "../src/session.ts";

it.effect(
  "a refused open releases its transport before the caller scope ends",
  () =>
    Effect.gen(function* () {
      const released = yield* Deferred.make<undefined>();

      const refused = session(
        Effect.andThen(
          Effect.addFinalizer(() => Deferred.succeed(released, undefined)),
          Effect.fail("refused")
        )
      );

      expect(yield* Effect.flip(refused)).toBe("refused");
      expect(yield* Deferred.isDone(released)).toBe(true);
    })
);

it.effect(
  "interrupting blocked input cancels its operation; a peer reset after output leaves an unknown outcome",
  () =>
    Effect.gen(function* () {
      const [wire, peer] = duplexPair();

      const guest = performServerHandshake(peer, {
        settings: { initialWindowSize: 32_768 },
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          guest.destroy();
          peer.destroy();
        })
      );

      const client = yield* session(
        NodeSocket.fromDuplex(Effect.succeed(wire))
      );

      const cancelled = yield* Deferred.make<number>();
      guest.once("stream", (stream) => {
        stream.respond();
        stream.once("aborted", () => {
          Deferred.doneUnsafe(cancelled, Effect.succeed(stream.rstCode));
        });
      });
      const upload = yield* client.open("upload");
      yield* upload.accepted;
      yield* upload.write(new Uint8Array(32_768));

      const blocked = yield* Effect.forkChild(upload.write(new Uint8Array(1)), {
        startImmediately: true,
      });

      expect((yield* Effect.flip(upload.end))._tag).toBe("InputBusy");
      yield* Fiber.interrupt(blocked);
      expect(yield* Deferred.await(cancelled)).toBe(constants.NGHTTP2_CANCEL);
      expect(yield* Effect.flip(upload.result)).toMatchObject({
        _tag: "OperationCancelled",
        id: upload.id,
      });

      guest.once("stream", (stream) => {
        stream.respond({}, { waitForTrailers: true });
        stream.write(new Uint8Array([1]));
        stream.once("data", () => {
          stream.close(constants.NGHTTP2_CANCEL);
        });
      });
      const download = yield* client.open("download");
      yield* download.accepted;
      yield* Stream.runHead(download.output);
      yield* download.write(new Uint8Array([2]));
      expect(
        yield* Effect.flip(Stream.runDrain(download.output))
      ).toMatchObject({
        _tag: "OperationInterrupted",
        id: download.id,
        outcome: "unknown",
        resetCode: constants.NGHTTP2_CANCEL,
      });
    })
);
