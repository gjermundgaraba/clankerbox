import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  download,
  exec,
  readFile,
  upload,
  writeFile,
} from "@gjermundgaraba/clankerbox-sdk/node";
import type { Operation, Session } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Predicate,
  Queue,
  Stream,
} from "effect";
import { expect } from "vite-plus/test";

import { sessionMachine, shippedMachine } from "./support.ts";

const machine = Effect.gen(function* () {
  const served = yield* sessionMachine;
  const fs = yield* FileSystem.FileSystem;
  const dir = path.join(served.root, "var/lib/clankerbox");

  const fixture = fileURLToPath(
    new URL("../../guest/target/release/examples/session", import.meta.url)
  );

  return {
    ...served,
    install: Effect.andThen(
      fs.copyFile(fixture, path.join(dir, "fixture")),
      fs.rename(path.join(dir, "fixture"), path.join(dir, "guest"))
    ),
    mismatch: fs.writeFileString(path.join(dir, "instance"), "different\n"),
  };
});

const bytes = (op: Pick<Operation, "output">) =>
  Effect.map(Stream.runCollect(op.output), (parts) => Buffer.concat(parts));

const discard = () => Effect.void;

const append = (parts: Uint8Array[]) => (chunk: Uint8Array) =>
  Effect.sync(() => {
    parts.push(chunk);
  });

const delayed = Effect.fnUntraced(function* (link: Session, input: Uint8Array) {
  const op = yield* link.open("echo");

  yield* op.write(input);
  yield* op.end;
  yield* op.result;

  return op;
});

const interrupted = (op: Operation) =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(op.result)).toMatchObject({
      _tag: "OperationInterrupted",
      id: op.id,
      outcome: "unknown",
    });
  });

const blocked = Effect.fnUntraced(function* (link: Session) {
  const stall = yield* link.open("stall");

  yield* stall.accepted;

  const writing = yield* Effect.forkChild(
    Effect.flip(stall.write(randomBytes(1024 * 1024)))
  );

  const read = yield* Stream.toPull(stall.output);

  yield* read;

  return { stall, writing };
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "guest commands drain binary pipes separately, cancel one stalled command and confirm a timeout even after exec env -i",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* shippedMachine;
        const link = yield* connect;

        for (const forged of [
          { argv: [], scriptBytes: 0 },
          { argv: ["true"], startup: "start" },
          { argv: ["true"], env: { CLANKERBOX_EXEC: "substitute" } },
          { argv: ["echo", "a\0b"] },
          { argv: ["true"], user: "ad\0min" },
          { argv: ["true"], env: { TOKEN: "secret\0" } },
          { argv: ["true"], cwd: "/tmp\0" },
        ]) {
          const op = yield* link.open("exec");
          const options = Buffer.from(JSON.stringify(forged));
          const size = Buffer.alloc(4);
          size.writeUInt32BE(options.length);
          yield* op.write(Buffer.concat([size, options]));
          yield* op.end;
          const refusal = yield* bytes(op);
          yield* op.result;
          expect(JSON.parse(refusal.toString("utf8", 5))).toStrictEqual({
            _tag: "NotStarted",
            reason: "invalid",
          });
        }

        const stalled = yield* Deferred.make<undefined>();
        const cancelled = '"${CLANKERBOX_ROOT-}/var/lib/clankerbox/cancelled"';

        const blockedWriter = yield* Effect.forkChild(
          exec(link, {
            argv: ["sh", "-ec", `echo $$ > ${cancelled}; exec cat /dev/zero`],
            stdout: () =>
              Effect.andThen(
                Deferred.succeed(stalled, undefined),
                Effect.never
              ),
            stderr: discard,
          })
        );

        yield* Deferred.await(stalled);
        const input = randomBytes(1024 * 1024 + 7);
        const out: Uint8Array[] = [];
        const err: Uint8Array[] = [];

        const status = yield* exec(link, {
          argv: [
            "/bin/sh",
            "-c",
            '(head -c 131072 /dev/zero; printf "%s" "$NOTE") >&2 & cat; wait; exit 9',
          ],
          env: { NOTE: "tail\n" },
          stdin: Stream.make(input),
          stdout: append(out),
          stderr: append(err),
        });

        expect(status).toStrictEqual({ _tag: "Exited", code: 9 });
        expect(Buffer.concat(out).equals(input)).toBe(true);
        expect(
          Buffer.concat(err).equals(
            Buffer.concat([Buffer.alloc(131_072), Buffer.from("tail\n")])
          )
        ).toBe(true);
        yield* Fiber.interrupt(blockedWriter);

        const pid: Uint8Array[] = [];

        const timeout = yield* exec(link, {
          argv: ["sh", "-c", 'printf %s "$$"; exec env -i sleep 60'],
          timeoutSeconds: 1,
          stdout: append(pid),
          stderr: discard,
        });

        expect(timeout).toStrictEqual({ _tag: "TimedOut", confirmed: true });
        const child = Buffer.concat(pid).toString();

        expect(child).toMatch(/^\d+$/u);

        const check = yield* exec(link, {
          argv: [
            "sh",
            "-ec",
            `other=$(cat ${cancelled}); rm ${cancelled}; ! kill -0 "$1" 2>/dev/null && ! kill -0 "$other" 2>/dev/null`,
            "check",
            child,
          ],
          stdout: discard,
          stderr: discard,
        });

        expect(check).toStrictEqual({ _tag: "Exited", code: 0 });
      })
  );

  it.effect(
    "guest files can be replaced during a stalled download but not by an incomplete upload",
    () =>
      Effect.gen(function* () {
        const { connect, dir } = yield* shippedMachine;
        const link = yield* connect;
        const file = { path: path.join(dir, "literal $name ☃") };
        const input = randomBytes(4 * 1024 * 1024 + 7);
        const source = Stream.make(Buffer.alloc(0), input);

        yield* upload(link, { ...file, source });
        expect(input.equals(yield* readFile(link, file))).toBe(true);

        const original = Buffer.from("original\n");

        yield* download(link, file).pipe(
          Stream.take(1),
          Stream.runForEach(() => writeFile(link, { ...file, data: original }))
        );

        const error = new Error("source failed");

        const failed = upload(link, {
          ...file,
          source: Stream.concat(source, Stream.fail(error)),
        });

        expect(yield* Effect.flip(failed)).toBe(error);

        const stalled = yield* Deferred.make<undefined>();

        const wait = Effect.andThen(
          Deferred.succeed(stalled, undefined),
          Effect.never
        );

        const writing = yield* Effect.forkChild(
          upload(link, {
            ...file,
            source: Stream.concat(source, Stream.fromEffect(wait)),
          })
        );

        yield* Deferred.await(stalled);
        yield* Fiber.interrupt(writing);

        const refused = upload(link, { path: dir, source: Stream.never });

        expect(yield* Effect.flip(refused)).toMatchObject({
          _tag: "FileFailure",
          direction: "upload",
          path: dir,
          reason: "not-file",
        });

        const incomplete = yield* link.open("upload");
        const metadata = Buffer.from(JSON.stringify(file));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(metadata.length);
        yield* incomplete.write(
          Buffer.concat([length, metadata, Buffer.from([0, 0, 0, 1, 42])])
        );
        yield* incomplete.end;
        expect((yield* Effect.flip(incomplete.result))._tag).toBe(
          "OperationFailed"
        );
        expect(original.equals(yield* readFile(link, file))).toBe(true);
      })
  );

  it.effect(
    "guest forwarding keeps both half-closes independent and frees a stalled socket and its slot on cancellation",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* sessionMachine;
        const link = yield* connect;
        const peers: Socket[] = [];
        const accepted = yield* Queue.unbounded<Socket>();

        const server = createServer({ allowHalfOpen: true }, (peer) => {
          peers.push(peer);
          Queue.offerUnsafe(accepted, peer);
        });

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            server.close();

            for (const peer of peers) {
              peer.destroy();
            }
          })
        );

        const port = yield* Effect.promise(async () => {
          server.listen(0, "127.0.0.1");
          await once(server, "listening");
          const address = server.address();

          if (address === null || Predicate.isString(address)) {
            throw new Error("expected a TCP listener");
          }

          return address.port;
        });

        const dial = Effect.gen(function* () {
          const tcp = yield* link.connect(port);
          const peer = yield* Queue.take(accepted);

          const received = Effect.promise(
            async () => await buffer(peer.iterator({ destroyOnReturn: false }))
          );

          return { tcp, peer, received };
        });

        const request = randomBytes(131_073);
        const reply = randomBytes(131_075);
        const guestFirst = yield* dial;
        yield* Effect.replicateEffect(dial, 13, { discard: true });

        const closed = yield* Deferred.make<undefined>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const stalled = yield* dial;
            yield* stalled.tcp.end;
            yield* stalled.received;
            stalled.peer.on("error", () => {});
            stalled.peer.once("close", () => {
              Deferred.doneUnsafe(closed, Effect.undefined);
            });
            stalled.peer.end(Buffer.alloc(16 * 1024 * 1024));
            const read = yield* Stream.toPull(stalled.tcp.output);
            yield* read;

            guestFirst.peer.end(reply);
            expect((yield* bytes(guestFirst.tcp)).equals(reply)).toBe(true);
            expect(stalled.peer.writableLength).toBeGreaterThan(0);
            expect((yield* Effect.flip(link.open("exec")))._tag).toBe(
              "SessionBusy"
            );
          })
        );
        yield* Deferred.await(closed);

        const clientFirst = yield* dial;

        for (const { tcp, received } of [guestFirst, clientFirst]) {
          const reading = yield* Effect.forkChild(received);
          yield* tcp.write(request);
          yield* tcp.end;
          expect((yield* Fiber.join(reading)).equals(request)).toBe(true);
        }

        clientFirst.peer.end(reply);
        expect((yield* bytes(clientFirst.tcp)).equals(reply)).toBe(true);
        yield* guestFirst.tcp.result;
        yield* clientFirst.tcp.result;

        const cut = yield* dial;
        yield* cut.tcp.write(request.subarray(0, 7));
        yield* Effect.promise(async () => {
          await once(cut.peer, "readable");
        });
        const reading = buffer(cut.peer);
        yield* cut.tcp.cancel;
        yield* Effect.promise(async () => {
          await expect(reading).rejects.toMatchObject({ code: "ECONNRESET" });
        });

        server.close();
        expect(yield* Effect.flip(link.connect(port))).toMatchObject({
          _tag: "OperationRefused",
          status: 502,
        });
      })
  );

  it.effect(
    "a blocked transfer can be reset without resuming it or losing keystrokes or bulk bytes",
    () =>
      Effect.gen(function* () {
        const { connect, install } = yield* machine;
        yield* install;
        const link = yield* connect;
        const { stall, writing } = yield* blocked(link);
        const bulk = yield* link.open("echo");
        const input = randomBytes(4 * 1024 * 1024);

        const uploading = yield* Effect.forkChild(
          Effect.andThen(bulk.write(input), bulk.end)
        );

        const released = yield* link.open("released");
        yield* released.end;
        const keys = yield* link.open("echo", "interactive");
        const key = yield* Stream.toPull(keys.output);

        const type = Effect.fnUntraced(function* (byte: number) {
          yield* keys.write(Uint8Array.of(byte));

          return Buffer.concat(yield* key);
        });

        expect(yield* type(0)).toStrictEqual(Buffer.from([0]));
        expect(uploading.pollUnsafe()).toBeUndefined();
        expect(writing.pollUnsafe()).toBeUndefined();
        yield* stall.cancel;
        yield* released.result;
        expect(yield* Fiber.join(writing)).toMatchObject({
          _tag: "OperationCancelled",
          id: stall.id,
        });
        expect(yield* type(255)).toStrictEqual(Buffer.from([255]));

        const received = yield* Stream.runFold(
          bulk.output,
          () => createHash("sha256"),
          (hash, part) => hash.update(part)
        );

        yield* Fiber.join(uploading);
        yield* bulk.result;
        expect(received.digest("hex")).toBe(
          createHash("sha256").update(input).digest("hex")
        );
        yield* keys.end;
        yield* keys.result;
      })
  );

  it.effect(
    "unread output still costs a slot, including after a successful result and a subsequent disconnect",
    () =>
      Effect.gen(function* () {
        const { connect, install } = yield* machine;
        yield* install;
        const link = yield* connect;
        const data = randomBytes(16_384);

        const rest = yield* Effect.forEach(Array.from({ length: 14 }), () =>
          delayed(link, data)
        );

        const empty = yield* delayed(link, Buffer.alloc(0));
        const refused = yield* link.open("unknown");

        expect(yield* Effect.flip(refused.accepted)).toMatchObject({
          _tag: "OperationRefused",
          status: 404,
        });

        const final = yield* delayed(link, data);

        expect((yield* Effect.flip(link.open("echo")))._tag).toBe(
          "SessionBusy"
        );
        const other = yield* link.open("echo", "interactive");

        yield* other.accepted;
        expect(yield* bytes(empty)).toStrictEqual(Buffer.alloc(0));
        expect(yield* bytes(final)).toStrictEqual(data);
        const last = yield* link.open("disconnect");

        yield* interrupted(last);
        yield* interrupted(other);
        expect((yield* Effect.flip(link.open("echo")))._tag).toBe(
          "SessionClosed"
        );

        for (const op of rest) {
          expect(yield* bytes(op)).toStrictEqual(data);
          yield* op.result;
        }

        const fresh = yield* connect;
        const failed = yield* fresh.open("fail");

        yield* failed.write(data);
        expect(yield* Effect.flip(failed.result)).toMatchObject({
          _tag: "OperationFailed",
          id: failed.id,
        });
      })
  );

  it.effect(
    "a stop cuts a session still opening and one already serving, and a fresh session must verify the disk again",
    () =>
      Effect.gen(function* () {
        const { client, host, id, connect, install, mismatch } = yield* machine;
        const slow = host.fake.holdNext("exec");
        const openingSlow = yield* Effect.forkChild(connect);
        yield* slow.entered;
        yield* Effect.sleep("11 seconds");
        yield* slow.release;
        const shipped = yield* Fiber.join(openingSlow);
        const unknown = yield* shipped.open("echo");

        expect(yield* Effect.flip(unknown.result)).toMatchObject({
          _tag: "OperationRefused",
          status: 404,
        });
        yield* unknown.cancel;

        yield* install;
        const { stall } = yield* blocked(yield* connect);
        const launch = host.fake.holdNext("exec");
        const opening = yield* Effect.forkChild(Effect.flip(connect));

        yield* launch.entered;
        yield* client.stopMachine({ id });
        yield* interrupted(stall);
        yield* Fiber.join(opening);
        expect((yield* Effect.flip(connect))._tag).toBe("WrongState");
        yield* client.startMachine({ id });
        yield* mismatch;
        expect(yield* Effect.flip(connect)).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "identity",
          id,
        });
      })
  );
});
