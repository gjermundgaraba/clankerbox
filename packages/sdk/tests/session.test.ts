import { constants, performServerHandshake } from "node:http2";
import type { ServerHttp2Stream } from "node:http2";
import { duplexPair } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { it } from "@effect/vitest";
import { encodeFrame, FrameType } from "@gjermundgaraba/clankermux/proto";
import { Deferred, Duration, Effect, Fiber, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { reserveCommand } from "../src/holds.ts";
import { Client, HoldLost, Unconfirmed } from "../src/index.ts";
import { attachTerminal, exec, runCommand, runTerminal } from "../src/node.ts";
import { holds, session } from "../src/session.ts";
import { elapsing, ticking } from "./clock.ts";
import { stubServer, transport } from "./stub-server.ts";
import { callerToken } from "./tls.ts";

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

const connected = Effect.gen(function* () {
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

  const client = yield* session(NodeSocket.fromDuplex(Effect.succeed(wire)));

  return { client, guest, peer };
});

it.effect(
  "interrupting blocked input cancels its operation; a peer reset after output leaves an unknown outcome",
  () =>
    Effect.gen(function* () {
      const { client, guest } = yield* connected;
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

it.effect("interrupting a pending TCP dial resets the stream", () =>
  Effect.gen(function* () {
    const { client, guest } = yield* connected;
    const pending = yield* Deferred.make<undefined>();
    const reset = yield* Deferred.make<number>();
    guest.once("stream", (stream) => {
      stream.once("aborted", () => {
        Deferred.doneUnsafe(reset, Effect.succeed(stream.rstCode));
      });
      Deferred.doneUnsafe(pending, Effect.undefined);
    });

    const dial = yield* Effect.forkChild(client.connect(8080));
    yield* Deferred.await(pending);
    yield* Fiber.interrupt(dial);
    expect(yield* Deferred.await(reset)).toBe(constants.NGHTTP2_CANCEL);
  })
);

it.effect(
  "a reset after the guest finishes sending is not a clean TCP close",
  () =>
    Effect.gen(function* () {
      const { client, guest } = yield* connected;
      guest.once("stream", (stream) => {
        stream.once("data", () => {
          stream.close(constants.NGHTTP2_CANCEL);
        });
        stream.end("reply");
      });
      const tcp = yield* client.connect(8080);
      expect(
        Buffer.concat(yield* Stream.runCollect(tcp.output)).toString()
      ).toBe("reply");
      yield* tcp.write(Buffer.from("more"));

      expect(yield* Effect.flip(tcp.result)).toMatchObject({
        _tag: "OperationInterrupted",
        id: tcp.id,
        outcome: "unknown",
        resetCode: constants.NGHTTP2_CANCEL,
      });
    })
);

it.effect(
  "a cut wire interrupts a pending dial and a connection awaiting the guest's FIN",
  () =>
    Effect.gen(function* () {
      const { client, guest, peer } = yield* connected;
      guest.once("stream", (stream) => {
        stream.respond();
        stream.resume();
      });
      const tcp = yield* client.connect(8080);
      yield* tcp.end;
      guest.once("stream", () => {
        peer.end();
      });
      expect((yield* Effect.flip(client.connect(8080)))._tag).toBe(
        "OperationInterrupted"
      );
      yield* client.closed;

      expect(yield* Effect.flip(tcp.result)).toMatchObject({
        _tag: "OperationInterrupted",
        id: tcp.id,
        outcome: "unknown",
      });
    })
);

it.effect("unread TCP output keeps a bulk slot after both peers send FIN", () =>
  Effect.gen(function* () {
    const { client, guest } = yield* connected;
    guest.on("stream", (stream) => {
      stream.resume();
      stream.end("reply");
    });

    for (const port of [0, 1.5, 65_536]) {
      expect((yield* Effect.flip(client.connect(port)))._tag).toBe(
        "InvalidOperation"
      );
    }

    const tcp = yield* client.connect(8080);
    yield* tcp.end;
    yield* Effect.replicateEffect(client.connect(8080), 14);

    expect((yield* Effect.flip(client.open("echo")))._tag).toBe("SessionBusy");
    expect(Buffer.concat(yield* Stream.runCollect(tcp.output)).toString()).toBe(
      "reply"
    );
    yield* tcp.result;
    yield* client.connect(8080);
  })
);

it.effect(
  "exec refuses invalid arguments and environment locally without disclosing them",
  () =>
    Effect.gen(function* () {
      const { client, guest } = yield* connected;
      guest.on("stream", (stream) => {
        stream.close(constants.NGHTTP2_CANCEL);
      });

      for (const options of [
        { argv: ["echo", "a\0b"] },
        { argv: ["echo", "\uD800"] },
        { argv: ["true"], user: "ad\0min" },
        { argv: ["true"], cwd: "/tmp/\0" },
        { argv: ["true"], env: { TOKEN: "secret\0" } },
        { argv: ["true"], env: { OK: "1", "1BAD": "secret" } },
        { argv: ["true"], env: { "A-B": "secret" } },
        { argv: ["true"], env: { CLANKERBOX_EXEC: "secret" } },
      ] as const) {
        const result = yield* exec(client, {
          ...options,
          stdout: () => Effect.void,
          stderr: () => Effect.void,
        });

        expect(result).toStrictEqual({ _tag: "NotStarted", reason: "invalid" });
      }
    })
);

const output = Buffer.from([1, 0, 0, 0, 1, 42]);

const withTrailers = (stream: ServerHttp2Stream) => {
  stream.respond({}, { waitForTrailers: true });
  stream.once("wantTrailers", () => {
    stream.sendTrailers({ "x-outcome": "ok" });
    stream.close(constants.NGHTTP2_NO_ERROR);
  });
};

const terminal = { id: "e831fdc6-5fe2-4cda-a82e-eff848fb2fd2" };

const launch = { argv: ["test"], env: { TOKEN: "private" } } as const;
const operator = { user: "dev" };

it.effect(
  "a lost command reply leaves the outcome unknown without replay",
  () =>
    Effect.gen(function* () {
      const { client, guest } = yield* connected;
      let launches = 0;
      guest.on("stream", (stream) => {
        stream.respond();
        stream.once("end", () => {
          launches += 1;
          stream.close(constants.NGHTTP2_CANCEL);
        });
        stream.resume();
      });

      expect(yield* Effect.flip(runCommand(client, launch))).toMatchObject({
        _tag: "OperationInterrupted",
        outcome: "unknown",
      });
      expect(launches).toBe(1);
    })
);

const unknownDispatch = {
  _tag: "TerminalDispatchUnknown",
  terminal: { ...terminal, ...operator },
};

const metadata = (payload: unknown) => {
  const data = Buffer.from(JSON.stringify(payload));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);

  return Buffer.concat([length, data]);
};

for (const { cut, delay, refusal, expected } of [
  {
    cut: "lost prepare reply",
    expected: { _tag: "OperationInterrupted" },
  },
  {
    cut: "revoked",
    refusal: new HoldLost({ message: "forced stop" }),
    expected: { _tag: "HoldLost" },
  },
  {
    cut: "unconfirmed",
    refusal: new Unconfirmed({ message: "lost promotion" }),
    expected: { _tag: "Unavailable", readOnly: false },
  },
  {
    cut: "promotion timeout",
    delay: 90,
    expected: { _tag: "Unavailable", readOnly: false },
  },
  {
    cut: "launch timeout",
    delay: 80,
    expected: { _tag: "TerminalFailure", reason: "prepare_timeout" },
  },
  {
    cut: "lost dispatch reply",
    delay: 80,
    expected: unknownDispatch,
  },
  {
    cut: "dispatch timeout",
    expected: unknownDispatch,
  },
]) {
  it.effect(
    `held launch: ${cut} never replays or sends an unconfirmed target`,
    () =>
      Effect.gen(function* () {
        const { client, guest } = yield* TestClock.withLive(connected);
        const url = "https://cbx.test";

        const server = stubServer({
          refuse: refusal ? { promoteTerminalHold: refusal } : {},
          answerAfter: { promoteTerminalHold: Duration.seconds(delay ?? 0) },
        });

        yield* Effect.addFinalizer(() => Effect.promise(server.dispose));

        const api = yield* Client.make({ url, token: callerToken }).pipe(
          Effect.provide(transport(new Map([[url, server]])))
        );

        const peer = yield* Deferred.make<ServerHttp2Stream>();
        const closed = yield* Deferred.make<undefined>();
        const bytes: Buffer[] = [];

        guest.on("stream", (stream) => {
          stream.respond();
          stream.once("data", () => {
            Deferred.doneUnsafe(peer, Effect.succeed(stream));
          });
          stream.on("data", (chunk: Buffer) => {
            bytes.push(chunk);
          });
          stream.once("end", () => {
            if (cut !== "dispatch timeout") {
              stream.close(constants.NGHTTP2_CANCEL);
            }
          });
          stream.once("close", () => {
            Deferred.doneUnsafe(closed, Effect.undefined);
          });
        });

        const run = runTerminal(
          {
            ...client,
            [holds]: { ...client[holds], command: reserveCommand(api, "dev") },
          },
          { ...operator, ...launch, keepAwake: true }
        );

        const fiber = yield* Effect.forkChild(Effect.flip(run));
        const stream = yield* Deferred.await(peer);

        if (cut === "launch timeout") {
          yield* TestClock.adjust("60 seconds");
        }

        if (cut === "lost prepare reply") {
          stream.close(constants.NGHTTP2_CANCEL);
        } else {
          stream.write(
            `${JSON.stringify({ uid: 501, session: terminal.id, log: "/log" })}\n`
          );
        }

        const error = yield* ticking(Fiber.join(fiber), "1 second");
        expect(error).toMatchObject(expected);
        yield* Deferred.await(closed);

        const prepare = metadata({ prepare: operator });
        expect(Buffer.concat(bytes)).toStrictEqual(
          expected === unknownDispatch
            ? Buffer.concat([prepare, metadata(launch)])
            : prepare
        );
        expect(server.reservations()).toStrictEqual([]);
        expect(
          server.calls.filter((call) => call === "hold.promote")
        ).toHaveLength(cut === "lost prepare reply" ? 0 : 1);
      })
  );
}

const channel = (type: FrameType, body?: unknown, id = 1) =>
  encodeFrame(type, id, Buffer.from(JSON.stringify(body) ?? ""));

const open = channel(FrameType.Open, { session: terminal.id });

const viewing = Effect.gen(function* () {
  const { client, guest } = yield* connected;
  const peer = yield* Deferred.make<ServerHttp2Stream>();
  guest.once("stream", (stream) => {
    withTrailers(stream);
    stream.resume();
    Deferred.doneUnsafe(peer, Effect.succeed(stream));
  });

  const admitted = yield* Deferred.make<undefined>();
  const revoked = yield* Deferred.make<never, HoldLost>();
  const released = yield* Queue.unbounded<string>();
  let count = 0;

  const reserve = Effect.gen(function* () {
    count += 1;
    const holdId = String(count);
    yield* Deferred.await(admitted);
    yield* Effect.addFinalizer(() => Queue.offer(released, holdId));

    return { holdId, check: Effect.void, lost: Deferred.await(revoked) };
  });

  const viewer = yield* attachTerminal(
    { ...client, [holds]: { ...client[holds], viewer: reserve } },
    terminal,
    "watch"
  );

  return {
    ...viewer,
    client,
    guest,
    peer: yield* Deferred.await(peer),
    admit: Deferred.succeed(admitted, undefined),
    revoke: Deferred.fail(
      revoked,
      new HoldLost({ id: "dev", message: "revoked" })
    ),
    released,
  };
});

it.effect(
  "one hold per OPEN, through keeping errors and CLOSE until confirmed detach",
  () =>
    Effect.gen(function* () {
      const { write, frames, peer, admit, released } = yield* viewing;
      const pull = yield* Stream.toPull(frames);

      const opening = yield* Effect.forkChild(write(open), {
        startImmediately: true,
      });

      expect((yield* Effect.flip(write(open)))._tag).toBe("InputBusy");
      yield* admit;
      yield* Fiber.join(opening);
      expect((yield* Effect.flip(write(open)))._tag).toBe("TerminalFailure");

      peer.write(channel(FrameType.Error, { code: "no_such_session" }));
      yield* pull;
      expect(yield* Queue.take(released)).toBe("1");
      yield* write(open);

      for (const frame of [
        channel(FrameType.Error, { code: "read_only" }),
        channel(FrameType.Error, { code: "invalid_request" }, 0),
        channel(FrameType.Exited, { code: 0 }),
      ]) {
        peer.write(frame);
        yield* pull;
      }

      yield* write(channel(FrameType.Close));
      expect(yield* Queue.size(released)).toBe(0);
      peer.write(channel(FrameType.Closed));
      yield* pull;
      expect(yield* Queue.take(released)).toBe("2");

      yield* write(open);
      peer.end(channel(FrameType.Output));
      expect(yield* Queue.take(released)).toBe("3");
    })
);

it.effect(
  "losing a hold cancels only its viewer, even with a stalled reader",
  () =>
    Effect.gen(function* () {
      const { write, frames, peer, client, guest, admit, revoke, released } =
        yield* viewing;

      yield* admit;
      yield* Effect.scoped(write(open));
      guest.once("stream", (stream) => {
        stream.respond();
        stream.pipe(stream);
      });
      const other = yield* client.connect(8080);
      peer.write(channel(FrameType.Output));
      yield* revoke;
      expect(yield* Queue.take(released)).toBe("1");
      expect((yield* Effect.flip(write(open)))._tag).toBe("HoldLost");
      expect(yield* Effect.flip(Stream.runDrain(frames))).toMatchObject({
        _tag: "HoldLost",
        id: "dev",
      });
      yield* other.write(Buffer.from("hello"));
      yield* other.end;
      expect(
        Buffer.concat(yield* Stream.runCollect(other.output)).toString()
      ).toBe("hello");
    })
);

const exited = Buffer.from('{"_tag":"Exited","code":9}');

const status = Buffer.concat([
  Buffer.from([3, 0, 0, 0, exited.length]),
  exited,
]);

it.effect(
  "exec stops a blocked upload on trailers without discarding unread output",
  () =>
    Effect.gen(function* () {
      const { client, guest } = yield* connected;
      const peer = yield* Deferred.make<ServerHttp2Stream>();
      const stopped = yield* Deferred.make<undefined>();
      guest.once("stream", (stream) => {
        withTrailers(stream);
        Deferred.doneUnsafe(peer, Effect.succeed(stream));
      });

      const stdin = Stream.fromEffect(
        Effect.gen(function* () {
          const stream = yield* Deferred.await(peer);
          stream.write(output);

          return new Uint8Array(65_536);
        })
      ).pipe(Stream.ensuring(Deferred.succeed(stopped, undefined)));

      const outcome = yield* exec(client, {
        argv: ["exit"],
        stdin,
        stdout: () =>
          Effect.gen(function* () {
            const stream = yield* Deferred.await(peer);
            stream.end(status);
            yield* Deferred.await(stopped);
          }),
        stderr: () => Effect.void,
      });

      expect(outcome).toStrictEqual({ _tag: "Exited", code: 9 });
    })
);

it.effect("exec requires one complete status and successful trailers", () =>
  Effect.gen(function* () {
    const { client, guest } = yield* connected;

    for (const { body, trailers } of [
      { body: status, trailers: false },
      { body: status.subarray(0, -1), trailers: true },
      { body: Buffer.concat([status, status]), trailers: true },
      { body: Buffer.from([3, 0, 0, 0, 2, 123, 125]), trailers: true },
    ]) {
      guest.once("stream", (stream) => {
        if (trailers) {
          withTrailers(stream);
        } else {
          stream.respond();
        }

        stream.end(body);
      });

      const run = exec(client, {
        argv: ["exit"],
        stdout: () => Effect.void,
        stderr: () => Effect.void,
      });

      expect(yield* Effect.flip(run)).toMatchObject({
        _tag: "OperationInterrupted",
        outcome: "unknown",
      });
    }
  })
);

it.effect(
  "exec resets a stream stalled at the output sink when its deadline elapses",
  () =>
    Effect.gen(function* () {
      const { client, guest } = yield* connected;
      const blocked = yield* Deferred.make<undefined>();
      const reset = yield* Deferred.make<number>();
      guest.once("stream", (stream) => {
        stream.respond();
        stream.write(output);
        stream.once("aborted", () => {
          Deferred.doneUnsafe(reset, Effect.succeed(stream.rstCode));
        });
      });

      const run = exec(client, {
        argv: ["run"],
        timeoutSeconds: 1,
        stdout: () =>
          Effect.andThen(Deferred.succeed(blocked, undefined), Effect.never),
        stderr: () => Effect.void,
      });

      expect(
        yield* elapsing("31 seconds", Effect.flip(run), Deferred.await(blocked))
      ).toMatchObject({
        _tag: "OperationInterrupted",
        outcome: "unknown",
      });
      expect(yield* Deferred.await(reset)).toBe(constants.NGHTTP2_CANCEL);
    })
);
