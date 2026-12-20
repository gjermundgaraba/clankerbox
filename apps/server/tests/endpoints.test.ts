import { once } from "node:events";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { text } from "node:stream/consumers";
import { checkServerIdentity, connect as tls } from "node:tls";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { bulkStreams } from "@gjermundgaraba/clankerbox-sdk/forward";
import { testTls } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { Effect } from "effect";
import { assert, expect } from "vite-plus/test";

import { loopback } from "./loopback.ts";
import { clientOf, request, seed, withClient } from "./support.ts";

const address = "127.0.0.1";

const tcp = (port: number) => ({
  address,
  host: "machines.example",
  firstPort: port,
  lastPort: port,
});

const http = { ...testTls, address, port: 0, domain: "guest.example" };

const visitor = Effect.fnUntraced(function* <A extends Socket>(socket: A) {
  socket.on("error", () => {});
  yield* Effect.addFinalizer(() => Effect.sync(() => socket.destroy()));

  return socket;
});

const closed = (socket: Socket) =>
  Effect.callback<undefined>((resume) => {
    if (socket.closed) {
      resume(Effect.undefined);
    } else {
      socket.once("close", () => {
        resume(Effect.undefined);
      });
    }
  });

const received = (socket: Socket) =>
  Effect.promise(
    async () => await text(socket.iterator({ destroyOnReturn: false }))
  );

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "competing publishes share a TCP port across restarts; it neither holds nor wakes the guest and is never reassigned",
    () =>
      Effect.gen(function* () {
        const guest = yield* loopback;

        const { client, crash, start } = yield* withClient({
          publish: { tcp: tcp(guest.port) },
        });

        yield* seed(client);

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const target = { id, guestPort: guest.port, mode: "tcp" } as const;
        const publish = client.publishEndpoint(target);

        expect(yield* Effect.flip(publish)).toMatchObject({
          _tag: "BindFailed",
          port: guest.port,
        });
        expect(yield* client.listEndpoints({ id })).toStrictEqual([]);

        yield* crash;
        const enabled = yield* start({ tcp: tcp(0) });

        const [one, two] = yield* Effect.all([publish, publish], {
          concurrency: 2,
        });

        expect(one).toStrictEqual(two);
        assert(one.mode === "tcp");
        const { endpointId, port } = one;
        yield* enabled.crash;

        const restored = yield* start({ tcp: tcp(port) });
        expect(yield* client.listEndpoints({ id })).toStrictEqual([one]);
        const dial = () => visitor(connect(port, address));
        const active = yield* dial();
        const peer = yield* guest.accept;
        peer.on("error", () => {});
        yield* client.stopMachine({ id });
        yield* closed(active);
        yield* closed(yield* dial());
        expect((yield* client.getMachine({ id })).state).toBe("stopped");

        yield* client.startMachine({ id });

        const sibling = yield* dial();
        const stalled = yield* guest.accept;
        stalled.on("error", () => {});

        const retry = yield* visitor(
          connect({ port, host: address, allowHalfOpen: true })
        );

        const service = yield* guest.accept;
        service.end("guest");
        expect(yield* received(retry)).toBe("guest");
        const upload = "client".repeat(192 * 1024);
        retry.end(upload);
        yield* closed(retry);
        sibling.resetAndDestroy();
        yield* closed(stalled);
        expect(yield* received(service)).toBe(upload);

        yield* restored.crash;
        const disabled = yield* start({});
        expect(yield* client.listEndpoints({ id })).toStrictEqual([
          { ...target, endpointId, port, disabled: true },
        ]);
        expect(yield* Effect.flip(publish)).toMatchObject({
          _tag: "PublishingDisabled",
        });
        yield* client.unpublishEndpoint({
          endpointId: endpointId.toUpperCase(),
        });
        yield* disabled.crash;
        yield* start({ tcp: tcp(port) });
        expect(yield* Effect.flip(publish)).toMatchObject({
          _tag: "PortsExhausted",
        });
      })
  );

  it.effect(
    "SNI pins a management path to the guest and unpublishing a stalled sibling leaves it connected",
    () =>
      Effect.gen(function* () {
        const { client, host, httpPort, url } = yield* withClient({
          publish: { http, tcp: tcp(0) },
        });

        assert.isDefined(httpPort);
        yield* seed(client);

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const publish = (guestPort: number) =>
          client.publishEndpoint({ id, guestPort, mode: "http" });

        const first = yield* loopback;
        const second = yield* loopback;
        const pendingRoute = yield* publish(first.port);
        const other = yield* publish(second.port);
        assert(pendingRoute.mode === "http" && other.mode === "http");
        const pendingName = new URL(pendingRoute.url).hostname;
        const sibling = new URL(other.url).hostname;

        const dial = (servername: string) =>
          visitor(
            tls({
              host: address,
              port: httpPort,
              servername,
              ALPNProtocols: ["h2", "http/1.1"],
              checkServerIdentity: (_, cert) =>
                checkServerIdentity(address, cert),
            })
          );

        const raw = yield* client.publishEndpoint({
          id,
          guestPort: first.port,
          mode: "tcp",
        });

        assert(raw.mode === "tcp");

        for (const unknown of [
          "",
          `${sibling}.invalid`,
          `${raw.endpointId}.${http.domain}`,
        ]) {
          const refused = yield* dial(unknown);
          refused.write(`GET / HTTP/1.1\r\nHost: ${sibling}\r\n\r\n`);
          yield* closed(refused);
        }

        const launch = host.fake.holdNext("exec");
        const blocked = yield* dial(sibling);
        yield* launch.entered;

        const pending = yield* Effect.forEach(
          Array.from({ length: bulkStreams }),
          () => dial(pendingName)
        );

        yield* Effect.raceAll(pending.map(closed));
        yield* client.unpublishEndpoint({
          endpointId: pendingRoute.endpointId,
        });
        yield* Effect.forEach(pending, closed);
        yield* launch.release;

        const writer = yield* second.accept;
        writer.on("error", () => {});
        writer.end(Buffer.alloc(16 * 1024 * 1024));
        yield* Effect.promise(async () => {
          await once(blocked, "readable");
        });

        const web = yield* publish(first.port);
        assert(web.mode === "http");
        const name = new URL(web.url).hostname;
        const browser = yield* dial(name);
        const query = `POST /api/listMachines HTTP/1.1\r\nHost: ${sibling}\r\nOrigin: ${other.url}\r\nContent-Length: 2\r\n\r\n{}`;
        browser.write(query);
        const service = yield* first.accept;
        expect(browser.alpnProtocol).toBe("http/1.1");
        expect(writer.writableLength).toBeGreaterThan(0);
        const old = { endpointId: other.endpointId };
        yield* client.unpublishEndpoint(old);
        yield* closed(writer);
        blocked.resume();
        yield* closed(blocked);

        const { holdId } = yield* client.holdMachine({ id });
        expect(yield* Effect.flip(client.deleteMachine({ id }))).toMatchObject({
          _tag: "Held",
        });
        browser.end();
        expect(yield* received(service)).toBe(query);
        service.end("guest");
        expect(yield* received(browser)).toBe("guest");
        yield* client.releaseHold({ id, holdId });

        const fresh = yield* publish(second.port);
        expect(fresh.endpointId).not.toBe(old.endpointId);
        yield* client.unpublishEndpoint(old);
        yield* closed(yield* dial(sibling));
        expect(yield* client.listEndpoints({ id })).toContainEqual(fresh);

        yield* host.dispose;
        const asking = yield* clientOf(url, { noWait: true });
        yield* asking.deleteMachine({ id });
        expect(yield* client.listEndpoints({ id })).toStrictEqual([]);
        yield* Effect.promise(async () => {
          const socket = connect(raw.port, address);

          try {
            await expect(once(socket, "connect")).rejects.toMatchObject({
              code: "ECONNREFUSED",
            });
          } finally {
            socket.destroy();
          }
        });
      })
  );
});
