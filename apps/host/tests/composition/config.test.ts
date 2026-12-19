import path from "node:path";

import { mintToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import type { Schema } from "effect";
import { expect } from "vite-plus/test";

import { loadConfig } from "../../src/composition/config.ts";

const image =
  "registry.example/ubuntu@sha256:0000000000000000000000000000000000000000000000000000000000000000";

const macImage =
  "registry.example/macos@sha256:0000000000000000000000000000000000000000000000000000000000000000";

const tls = { cert: "cert.pem", key: "key.pem" };

const config = {
  id: "smolvm",
  listen: { address: "100.64.0.10", port: 8484, tls, callers: "callers" },
  stateDir: "state",
  bases: { ubuntu: image },
  runtime: { smolvm: { prefix: "/opt/smolvm" } },
};

const guarded = (dir: string) =>
  Effect.gen(function* () {
    const plane = mintToken("host", "cp");

    yield* write(path.join(dir, "callers"), `${plane.line}\n`);
    yield* write(path.join(dir, "cert.pem"), "a certificate");
    yield* write(path.join(dir, "key.pem"), "a key");

    return { plane };
  });

const load = (contents: Schema.Json) =>
  Effect.gen(function* () {
    const file = path.join(yield* scratch, "host.json");

    yield* write(file, JSON.stringify(contents));
    yield* guarded(path.dirname(file));

    return { file, loaded: loadConfig(file) };
  });

const mac = {
  id: "tart",
  listen: { address: "100.64.0.20", port: 8484, tls, callers: "callers" },
  stateDir: "state",
  bases: { macos: macImage },
  runtime: {
    tart: { binary: "/opt/tart/2.42.0/tart.app/Contents/MacOS/tart" },
  },
};

const configured = (archives: Schema.Json) =>
  load({
    ...config,
    runtime: { smolvm: { ...config.runtime.smolvm, archives } },
  });

layer(NodeServices.layer)((it) => {
  it.effect(
    "a host config resolves its state dir against its own directory",
    () =>
      Effect.gen(function* () {
        const { file, loaded } = yield* load(config);
        const host = yield* loaded;

        expect(host).toMatchObject({
          id: "smolvm",
          listen: { address: "100.64.0.10" },
          stateDir: path.join(file, "..", "state"),
          bases: new Map([["ubuntu", image]]),
          runtime: { name: "smolvm", settings: { prefix: "/opt/smolvm" } },
        });
      })
  );

  it.effect(
    "shared snapshot credentials come only from files beside the config, over a private HTTPS origin",
    () =>
      Effect.gen(function* () {
        const settings = {
          endpoint: "https://store.test",
          bucket: "private",
          region: "test",
          cacheBytes: 10,
          accessKeyIdFile: "id",
          secretAccessKeyFile: "key",
        };

        for (const host of [
          configured(settings),
          load({
            ...mac,
            runtime: { tart: { ...mac.runtime.tart, archives: settings } },
          }),
        ]) {
          const { file, loaded } = yield* host;
          expect((yield* loaded).runtime.settings).toMatchObject({
            archives: {
              accessKeyIdFile: path.resolve(file, "../id"),
              secretAccessKeyFile: path.resolve(file, "../key"),
            },
          });
        }

        for (const invalid of [
          { endpoint: "http://store.test" },
          { endpoint: "https://user:do-not-print@store.test" },
          { endpoint: "https://store.test/?do-not-print" },
          { secretAccessKey: "do-not-print" },
          { cacheBytes: 0 },
        ]) {
          const { loaded: failed } = yield* configured({
            ...settings,
            ...invalid,
          });

          expect((yield* Effect.flip(failed)).message).not.toContain(
            "do-not-print"
          );
        }
      })
  );

  it.effect("a floating image cannot stand in for a pinned operator base", () =>
    Effect.gen(function* () {
      const { loaded } = yield* load({
        ...config,
        bases: { ubuntu: "ubuntu:latest" },
      });

      expect((yield* Effect.flip(loaded)).message).toContain("bases.ubuntu");
    })
  );

  it.effect(
    "provider keys resolve beside the config and Boxd requires a stopped base ID",
    () =>
      Effect.gen(function* () {
        const boxd = {
          ...config,
          bases: { ubuntu: "018f1aa6-9265-7a02-8da3-d09dd864fe07" },
          runtime: {
            boxd: {
              apiKeyFile: "provider-key",
              organization: "org-example",
              region: "fra",
            },
          },
        };

        for (const runtime of [
          boxd.runtime,
          { boat: { apiKeyFile: "provider-key" } },
        ]) {
          const { file, loaded } = yield* load({ ...boxd, runtime });
          expect((yield* loaded).runtime.settings).toMatchObject({
            apiKeyFile: path.resolve(file, "../provider-key"),
          });
        }

        const invalid = yield* load({ ...boxd, bases: { ubuntu: "ubuntu" } });
        expect((yield* Effect.flip(invalid.loaded)).message).toContain(
          "bases.ubuntu"
        );
      })
  );

  it.effect("a tart host config names its tart binary", () =>
    Effect.gen(function* () {
      const { file, loaded } = yield* load(mac);

      expect(yield* loaded).toMatchObject({
        id: "tart",
        listen: { address: "100.64.0.20" },
        stateDir: path.join(file, "..", "state"),
        bases: new Map([["macos", macImage]]),
        runtime: {
          name: "tart",
          settings: { binary: "/opt/tart/2.42.0/tart.app/Contents/MacOS/tart" },
        },
      });
    })
  );

  it.effect(
    "a host config names exactly one runtime the host drives, with that runtime's settings alone",
    () =>
      Effect.gen(function* () {
        for (const runtime of [
          {},
          { ...mac.runtime, ...config.runtime },
          { tart: { ...mac.runtime.tart, ramBudgetMib: 4096 } },
          { tart: {} },
          { smolvm: mac.runtime.tart },
          { linux: config.runtime.smolvm },
        ]) {
          const { loaded } = yield* load({ ...mac, runtime });
          const error = yield* Effect.flip(loaded);

          expect(error._tag, JSON.stringify(runtime)).toBe("Invalid");
          expect(error.message).toContain("runtime");
        }
      })
  );

  it.effect(
    "a host can listen on a socket, but a network listener always needs TLS and callers",
    () =>
      Effect.gen(function* () {
        const listen = { socket: "host.sock" };
        const { file, loaded } = yield* load({ ...config, listen });

        expect(yield* loaded).toMatchObject({
          listen: { socket: path.resolve(file, "../host.sock") },
        });
        const address = { address: "127.0.0.1", port: 8484 };

        for (const invalid of [
          address,
          { ...address, address: "100.64.0.10" },
          { ...address, address: "10.0.0.1" },
          { ...address, address: "::1" },
          { ...address, tls },
          { ...address, callers: "callers" },
        ]) {
          const result = yield* load({ ...config, listen: invalid });
          expect((yield* Effect.flip(result.loaded)).file).toBe(result.file);
        }
      })
  );
  it.effect(
    "with callers and tls a host listens on any address, and reads both",
    () =>
      Effect.gen(function* () {
        const { file, loaded } = yield* load({
          ...config,
          listen: {
            address: "37.27.63.112",
            port: 8484,
            tls,
            callers: "callers",
          },
        });

        const { plane } = yield* guarded(path.dirname(file));
        const host = yield* loaded;

        if ("socket" in host.listen) {
          throw new Error("not HTTPS");
        }

        expect(host.listen.address).toBe("37.27.63.112");
        expect(host.listen.callers.map(({ name }) => name)).toStrictEqual([
          "cp",
        ]);
        expect(
          Buffer.from(host.listen.callers[0]?.hash ?? []).toString("hex")
        ).toBe(plane.line.split(" ")[1]);
        expect(host.listen.tls).toStrictEqual({
          cert: "a certificate",
          key: "a key",
        });
      })
  );

  it.effect("an unknown key or a bad host ID is Invalid", () =>
    Effect.gen(function* () {
      for (const contents of [
        { ...config, labels: [] },
        { ...config, publish: { address: "127.0.0.1" } },
        { ...config, machinePorts: { first: 10_000, last: 19_999 } },
        { ...config, id: "Smolvm" },
      ]) {
        const { loaded } = yield* load(contents);

        expect((yield* Effect.flip(loaded))._tag).toBe("Invalid");
      }
    })
  );

  it.effect("a missing config file is Invalid, naming it", () =>
    Effect.gen(function* () {
      const missing = path.join(yield* scratch, "nope.json");

      const error = yield* Effect.flip(loadConfig(missing)).pipe(
        Effect.provide(NodeServices.layer)
      );

      expect(error._tag).toBe("Invalid");
      expect(error.file).toBe(missing);
      expect(error.message).toContain(missing);
    })
  );
});
