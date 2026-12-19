import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import {
  read,
  scratch,
  chmod,
  write,
  exists,
  stat,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { hostToken, postTo } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { Redacted, Duration, Effect, Fiber, Layer, Logger } from "effect";
import { expect } from "vite-plus/test";

import { hostLayer } from "../../src/composition/host.ts";
import type { HostSettings } from "../../src/settings.ts";
import { fakeRuntime } from "../fake-runtime.ts";
import type { FakeRuntimeName } from "../fake-runtime.ts";
import { finished, makes, ref, runningCommand } from "../operations-kit.ts";
import type { TestHost } from "../support.ts";
import {
  connection,
  emptyAnswer,
  hostConfig,
  testHost as started,
  loopbackServer,
} from "../support.ts";

const refused = (
  settings: HostSettings & { readonly port?: number },
  dir: string,
  as?: FakeRuntimeName,
  calls: string[] = []
) =>
  Effect.flip(
    Layer.build(
      hostLayer(
        settings,
        fakeRuntime({
          dir,
          as,
          onCall: (call) => {
            calls.push(call);
          },
        }).layer,
        loopbackServer(settings.port)
      )
    )
  ).pipe(Effect.scoped, Effect.provide(Logger.layer([])));

const running = (host: TestHost, name = "dev", digit = "1") =>
  Effect.gen(function* () {
    const machine = ref(name, { instance: digit.repeat(32) });

    const report = yield* finished(host, makes(name, { machine }));
    expect(report.status).toBe("done");

    return machine;
  });

const requestHead = (action: string, length: number) =>
  `POST /members/smolvm/host/${action} HTTP/1.1\r\nhost: host\r\ncontent-type: application/json\r\nauthorization: Bearer ${Redacted.value(hostToken)}\r\n${versionHeader}: ${version}\r\ncontent-length: ${length}\r\n\r\n`;

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a host that restarts answers another boot, and holds no operation of the last",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const first = yield* started({ dir });

        yield* first.operations.run({
          id: "op-1",
          boot: first.operations.boot,
          scope: { resource: "machine", name: "dev" },
          sequence: 1,
          step: {
            _tag: "remove",
            machine: { name: "dev", instance: "1".repeat(32) },
          },
        });
        yield* first.dispose;

        const second = yield* started({ dir });
        const report = yield* second.operations.wait("op-1");

        expect(report.status).toBe("absent");
        expect(report.boot).toBe(second.operations.boot);
        expect(report.boot).not.toBe(first.operations.boot);
      })
  );

  it.effect(
    "a stopping host refuses requests at once and waits for session cleanup without logging an error",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const errors: unknown[] = [];

        const host = yield* started({
          dir,
          logger: Logger.make(({ message, logLevel }) => {
            if (logLevel === "Error" || logLevel === "Fatal") {
              errors.push(message);
            }
          }),
        });

        const dev = yield* running(host);
        const other = yield* running(host, "other", "2");

        host.fake.calls.length = 0;

        const url = `${host.url}/members/smolvm`;

        const post = postTo("host", {
          [versionHeader]: version,
          authorization: `Bearer ${Redacted.value(hostToken)}`,
        });

        const answered = (action: string, body: unknown) =>
          Effect.timed(post(url, action, body)).pipe(
            Effect.map(([took, { status }]) => ({
              action,
              status,
              atOnce: Duration.toMillis(took) < 1000,
            }))
          );

        const command = yield* runningCommand(url, dev, "");
        const stopping = yield* Effect.forkChild(Effect.timed(host.dispose));

        expect(yield* Effect.flip(Fiber.join(command))).toMatchObject({
          _tag: "OperationInterrupted",
          outcome: "unknown",
        });

        const answers = yield* Effect.all(
          [
            answered("readHost", {}),
            answered("readMachines", { machines: [other] }),
            answered("readSizes", {
              target: { name: other.name, instance: other.instance },
            }),
            answered("session", { machine: other }),
            answered("runOperation", {
              id: "op-during-stop",
              boot: host.operations.boot,
              scope: { resource: "machine", name: "other" },
              sequence: 1,
              step: {
                _tag: "remove",
                machine: { name: other.name, instance: other.instance },
              },
            }),
            answered("waitOperation", { id: "op-during-stop" }),
            answered("collectOperation", { id: "op-during-stop" }),
          ],
          { concurrency: "unbounded" }
        );

        const [took] = yield* Fiber.join(stopping).pipe(
          Effect.timeout(Duration.seconds(30))
        );

        expect(answers).toStrictEqual(
          answers.map(({ action }) => ({ action, status: 503, atOnce: true }))
        );
        expect(
          host.fake.calls.filter((call) => call.endsWith(" other"))
        ).toStrictEqual([]);
        expect(errors).toStrictEqual([]);
        expect(Duration.toMillis(took)).toBeLessThan(10_000);
      }),
    60_000
  );

  it.effect(
    "a host stops despite incomplete requests and sends the whole 503 to a slow reader",
    () =>
      Effect.gen(function* () {
        const host = yield* started();
        const dev = yield* running(host);
        const reading = yield* connection(host.url);
        const unsent = yield* connection(host.url);
        const partial = yield* connection(host.url);
        const held = host.fake.holdNext("sizes");

        const input = JSON.stringify({
          target: { name: dev.name, instance: dev.instance },
        });

        reading.socket.write(
          requestHead("readSizes", Buffer.byteLength(input)) + input
        );
        unsent.socket.write(`${requestHead("readHost", 100_000)}{"padding":"`);

        yield* held.entered;

        const partway =
          "POST /members/smolvm/host/readHost HTTP/1.1\r\nhost: host\r\n";

        partial.socket.write(partway);
        reading.socket.write(partway);
        reading.socket.pause();
        yield* host.dispose.pipe(Effect.timeout(Duration.seconds(1)));
        reading.socket.resume();

        const closed = yield* Effect.forEach(
          [reading, unsent, partial],
          ({ closedWithin }) => closedWithin(Duration.millis(100))
        );

        for (const { socket } of [reading, unsent, partial]) {
          socket.destroy();
        }

        expect(closed).toStrictEqual([true, true, true]);
        expect(emptyAnswer(reading.read())).toBe(
          "HTTP/1.1 503 Service Unavailable"
        );
      })
  );

  it.effect(
    "a management socket needs a private directory and never replaces a file or a live listener",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const socket = path.join(dir, "host.sock");
        const listen = { socket };
        yield* chmod(dir, 0o755);
        expect((yield* Effect.flip(started({ listen })))._tag).toBe("Invalid");
        expect(yield* exists(socket)).toBe(false);
        yield* chmod(dir, 0o700);
        const file = path.join(dir, "file");
        yield* write(file, "keep");
        expect(
          (yield* Effect.flip(started({ listen: { socket: file } })))._tag
        ).toBe("Invalid");
        expect(yield* read(file)).toBe("keep");
        yield* started({ listen });
        const before = yield* stat(socket);
        expect((yield* Effect.flip(started({ listen })))._tag).toBe("Internal");
        expect((yield* stat(socket)).ino).toStrictEqual(before.ino);
      })
  );
  it.effect("a host whose address is taken says where it couldn't listen", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const { url } = yield* started({ dir });
      const port = Number(new URL(url).port);

      const failure = yield* refused({ ...hostConfig(dir), port }, dir);

      expect(failure._tag).toBe("Internal");
      expect(failure.message).toContain(`couldn't listen on 127.0.0.1:${port}`);
    })
  );
});
