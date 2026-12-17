import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  connection,
  emptyAnswer,
} from "@gjermundgaraba/clankerbox-host/testing";
import { Client, version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import * as NodeClient from "@gjermundgaraba/clankerbox-sdk/node";
import { read, scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { callerToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Redacted,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Schedule,
} from "effect";
import { expect } from "vite-plus/test";

import { serverLayer } from "../../src/composition/server.ts";
import {
  clientOf,
  createWithLogin,
  firstHost,
  plane,
  request,
  seed,
  running,
  withClient,
} from "../support.ts";

const heard = (lines: Array<readonly [string, string]>) =>
  Logger.make(({ logLevel, message }) => {
    lines.push([logLevel, String(message)]);
  });

layer(NodeServices.layer, { excludeTestServices: true })(
  "the control plane's journal",
  (it) => {
    it.effect("holds no line for an answered request, a refusal included", () =>
      Effect.gen(function* () {
        const lines: Array<readonly [string, string]> = [];

        const { client } = yield* withClient({ logger: heard(lines) });

        yield* seed(client);
        yield* client.createMachine(request);
        yield* client.listMachines();
        yield* Effect.flip(client.getMachine({ id: "nope" }));

        expect(
          lines.filter(([, message]) => !message.startsWith("Listening"))
        ).toStrictEqual([]);
      })
    );

    it.effect(
      "logs no error for a refusal answered 503, which is its client's",
      () =>
        Effect.gen(function* () {
          const lines: Array<readonly [string, string]> = [];

          const { client, host } = yield* withClient({ logger: heard(lines) });

          yield* seed(client);
          yield* host.dispose;

          const refused = yield* Effect.flip(client.createMachine(request));

          expect(refused).toMatchObject({ _tag: "Unavailable" });
          expect(
            lines.filter(([level]) => level === "Error" || level === "Fatal")
          ).toStrictEqual([]);
        })
    );

    it.effect(
      "holds no error for a request no route takes, one its client abandons, or one the stop cuts",
      () =>
        Effect.gen(function* () {
          const lines: Array<readonly [string, string]> = [];
          const served = yield* running({ logger: heard(lines) });
          const client = yield* clientOf(served.url);
          yield* seed(client);
          const stopping = firstHost(served).fake.holdNext("stop");

          const favicon = yield* Effect.promise(
            async () => await fetch(new URL("/favicon.ico", served.url))
          );

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* Effect.forkChild(Effect.exit(client.stopMachine({ id: dev })));
          yield* stopping.entered;

          const abandoned = yield* Effect.forkChild(
            client.getMachine({ id: dev, holdSeconds: 5 })
          );

          yield* Effect.sleep(Duration.millis(300));
          yield* Fiber.interrupt(abandoned);

          const cut = yield* Effect.forkChild(
            Effect.exit(client.getMachine({ id: dev, holdSeconds: 5 }))
          );

          yield* Effect.sleep(Duration.millis(300));
          yield* served.crash;
          yield* Fiber.join(cut);
          yield* stopping.release;

          expect(favicon.status).toBe(404);
          expect(
            lines.filter(([level]) => level === "Error" || level === "Fatal")
          ).toStrictEqual([]);
        })
    );
  }
);

const requestHead = (action: string, length: number) =>
  `POST /api/${action} HTTP/1.1\r\nhost: plane\r\ncontent-type: application/json\r\nauthorization: Bearer ${Redacted.value(callerToken)}\r\n${versionHeader}: ${version}\r\ncontent-length: ${length}\r\n\r\n`;

layer(NodeServices.layer, { excludeTestServices: true })(
  "the control plane's stop",
  (it) => {
    it.effect(
      "a control plane's stop waits on no connection whose request never completes, one that sent part of its headers, one pipelined part way behind a held read, or one whose body never comes, and ends at once",
      () =>
        Effect.gen(function* () {
          const served = yield* running();
          const client = yield* clientOf(served.url);
          yield* seed(client);
          const stopping = firstHost(served).fake.holdNext("stop");

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* Effect.forkChild(Effect.exit(client.stopMachine({ id: dev })));
          yield* stopping.entered;

          const held = yield* connection(served.url);
          const unsent = yield* connection(served.url);
          const partial = yield* connection(served.url);
          const heldInput = JSON.stringify({ id: dev, holdSeconds: 5 });
          const partway = "POST /api/getMachine HTTP/1.1\r\nhost: plane\r\n";

          held.socket.write(
            requestHead("getMachine", Buffer.byteLength(heldInput)) +
              heldInput +
              partway
          );
          unsent.socket.write(
            `${requestHead("createMachine", 100_000)}{"id":"late","spec":`
          );
          partial.socket.write(partway);

          yield* Effect.sleep(Duration.millis(300));

          const ended = yield* Effect.forkChild(served.crash).pipe(
            Effect.flatMap((crash) =>
              Fiber.join(crash).pipe(Effect.timeoutOption(Duration.seconds(2)))
            )
          );

          const closed = yield* Effect.forEach(
            [held, unsent, partial],
            ({ closedWithin }) => closedWithin(Duration.millis(100))
          );

          for (const { socket } of [held, unsent, partial]) {
            socket.destroy();
          }

          yield* stopping.release;

          expect({ stopEnded: ended._tag, closed }).toStrictEqual({
            stopEnded: "Some",
            closed: [true, true, true],
          });
        }),
      60_000
    );

    it.effect(
      "the client of an exec a control plane's stop cuts that reads slowly reads the control plane's whole 503 once the stop has ended",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const began = path.join(dir, "began");
          const served = yield* running();
          const client = yield* clientOf(served.url);

          yield* seed(client);

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          const exec = yield* connection(served.url);

          const execInput = JSON.stringify({
            id: dev,
            argv: ["/bin/sh", "-c", `: >"${began}"; sleep 30`],
          });

          exec.socket.write(
            requestHead("execMachine", Buffer.byteLength(execInput)) + execInput
          );

          yield* read(began).pipe(
            Effect.retry(Schedule.spaced(Duration.millis(20)))
          );

          exec.socket.pause();

          yield* served.crash;

          exec.socket.resume();

          const closed = yield* exec.closedWithin(Duration.seconds(1));

          exec.socket.destroy();

          expect({ answer: emptyAnswer(exec.read()), closed }).toStrictEqual({
            answer: "HTTP/1.1 503 Service Unavailable",
            closed: true,
          });
        }),
      60_000
    );

    it.effect(
      "a control plane told to stop cuts a request still open at once, and its client hears Unavailable, the action maybe run",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const began = path.join(dir, "began");
          const { url, crash } = yield* running();
          const client = yield* clientOf(url);

          yield* seed(client);

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          const exec = yield* Effect.forkChild(
            Effect.flip(
              client.execMachine({
                id: dev,
                argv: ["/bin/sh", "-c", `: >"${began}"; sleep 30`],
              })
            )
          );

          yield* read(began).pipe(
            Effect.retry(Schedule.spaced(Duration.millis(20)))
          );

          const [took] = yield* Effect.timed(crash);

          expect(Duration.toMillis(took)).toBeLessThan(5000);
          expect(yield* Fiber.join(exec)).toMatchObject({
            _tag: "Unavailable",
            readOnly: false,
          });
        })
    );

    it.effect(
      "a read held open when the control plane stops is cut at once, and its client hears Unavailable, retryable",
      () =>
        Effect.gen(function* () {
          const served = yield* running();
          const client = yield* clientOf(served.url);
          yield* seed(client);
          const stopping = firstHost(served).fake.holdNext("stop");

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* Effect.forkChild(Effect.exit(client.stopMachine({ id: dev })));
          yield* stopping.entered;

          const heldRead = yield* Effect.forkChild(
            Effect.flip(client.getMachine({ id: dev, holdSeconds: 5 }))
          );

          yield* Effect.sleep(Duration.millis(300));

          const [took] = yield* Effect.timed(served.crash);

          yield* stopping.release;

          expect(Duration.toMillis(took)).toBeLessThan(5000);
          expect(yield* Fiber.join(heldRead)).toMatchObject({
            _tag: "Unavailable",
            readOnly: true,
          });
        })
    );

    it.effect(
      "a wait reads on through a stop and a restart of the control plane, and ends where it asked",
      () =>
        Effect.gen(function* () {
          const planned = yield* plane();
          const first = yield* planned.start();
          const client = yield* clientOf(first.url);
          yield* seed(client);
          const stopping = firstHost(planned).fake.holdNext("stop");

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          const wait = yield* Effect.forkChild(client.stopMachine({ id: dev }));

          yield* stopping.entered;
          yield* Effect.sleep(Duration.millis(300));
          yield* first.crash;

          const second = yield* planned.start(Number(new URL(first.url).port));

          yield* Effect.addFinalizer(() => second.crash);
          yield* stopping.release;

          expect((yield* Fiber.join(wait)).machine).toMatchObject({
            state: "stopped",
            phase: "settled",
          });
        })
    );
  }
);

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "the Node client reaches both management sockets and SSH still publishes the host address",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const address = "127.0.0.2";

        const planned = yield* plane({
          runtime: { listen: { socket: path.join(dir, "host") }, address },
        });

        const listen = { socket: path.join(dir, "plane") };
        yield* Layer.build(
          serverLayer(planned.settings, listen).pipe(
            Layer.provide(NodeClient.http)
          )
        );

        const made = yield* Effect.flatMap(Client.Client, (client) =>
          createWithLogin(client)
        ).pipe(Effect.provide(NodeClient.layer(listen)));

        expect(made.ssh?.host).toBe(address);
      })
  );
});
