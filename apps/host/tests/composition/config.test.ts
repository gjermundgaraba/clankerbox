import path from "node:path";

import { mintToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import type { Schema } from "effect";
import { expect } from "vite-plus/test";

import { loadConfig } from "../../src/composition/config.ts";
import type { ReservedPorts } from "../../src/settings.ts";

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

const linuxDefault: ReservedPorts = {
  first: 32_768,
  last: 60_999,
  owner: "Linux's default ephemeral ports",
};

const guarded = (dir: string) =>
  Effect.gen(function* () {
    const plane = mintToken("host", "cp");

    yield* write(path.join(dir, "callers"), `${plane.line}\n`);
    yield* write(path.join(dir, "cert.pem"), "a certificate");
    yield* write(path.join(dir, "key.pem"), "a key");

    return { plane };
  });

const load = (contents: Schema.Json, ephemeral = linuxDefault) =>
  Effect.gen(function* () {
    const file = path.join(yield* scratch, "host.json");

    yield* write(file, JSON.stringify(contents));
    yield* guarded(path.dirname(file));

    return { file, loaded: loadConfig(file, ephemeral) };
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
    "a host config resolves its state dir against its own directory and defaults the machine ports",
    () =>
      Effect.gen(function* () {
        const { file, loaded } = yield* load(config);
        const host = yield* loaded;

        expect(host).toMatchObject({
          id: "smolvm",
          publishAddress: "100.64.0.10",
          listen: { address: "100.64.0.10" },
          stateDir: path.join(file, "..", "state"),
          bases: new Map([["ubuntu", image]]),
          machinePorts: { first: 10_000, last: 19_999 },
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
    "Boxd requires a stopped base ID and a private SSH relay even when it inherits the listener address",
    () =>
      Effect.gen(function* () {
        const boxd = {
          ...config,
          bases: { ubuntu: "018f1aa6-9265-7a02-8da3-d09dd864fe07" },
          runtime: {
            boxd: {
              apiKeyFile: "boxd-key",
              organization: "019ba6eb-cbc5-78d3-8066-33ccca934d4b",
              region: "fra",
            },
          },
        };

        const { file, loaded } = yield* load(boxd);
        expect((yield* loaded).runtime).toMatchObject({
          name: "boxd",
          settings: { apiKeyFile: path.resolve(file, "../boxd-key") },
        });

        for (const changes of [
          { bases: { ubuntu: "ubuntu" } },
          { listen: { ...config.listen, address: "203.0.113.7" } },
          { publish: { address: "2001:db8::1" } },
        ]) {
          const invalid = yield* load({ ...boxd, ...changes });
          expect((yield* Effect.flip(invalid.loaded))._tag).toBe("Invalid");
        }
      })
  );

  it.effect("a tart host config names its tart binary", () =>
    Effect.gen(function* () {
      const { file, loaded } = yield* load(mac);

      expect(yield* loaded).toMatchObject({
        id: "tart",
        publishAddress: "100.64.0.20",
        listen: { address: "100.64.0.20" },
        stateDir: path.join(file, "..", "state"),
        bases: new Map([["macos", macImage]]),
        machinePorts: { first: 10_000, last: 19_999 },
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
    "machine SSH ports are published on publish.address when the config sets one, any IP, and on listen.address otherwise",
    () =>
      Effect.gen(function* () {
        const apart = yield* (yield* load({
          ...config,
          publish: { address: "203.0.113.7" },
        })).loaded;

        const together = yield* (yield* load(config)).loaded;

        const named = yield* Effect.flip(
          (yield* load({ ...config, publish: { address: "linux.example" } }))
            .loaded
        );

        expect(apart.publishAddress).toBe("203.0.113.7");
        expect("address" in apart.listen && apart.listen.address).toBe(
          "100.64.0.10"
        );
        expect(together.publishAddress).toBe("100.64.0.10");
        expect(named.message).toContain("an IP address");
      })
  );

  it.effect(
    "a socket host needs a publish address and a network listener always needs TLS and callers",
    () =>
      Effect.gen(function* () {
        const listen = { socket: "host.sock" };

        const failed = yield* Effect.flip(
          (yield* load({ ...config, listen })).loaded
        );

        expect(failed.message).toContain("publish.address");

        const { file, loaded } = yield* load({
          ...config,
          listen,
          publish: { address: "127.0.0.1" },
        });

        expect(yield* loaded).toMatchObject({
          listen: { socket: path.resolve(file, "../host.sock") },
          publishAddress: "127.0.0.1",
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
    "a host that would publish machines' SSH on every address, as a wildcard listen.address without publish.address would, is refused, saying to set publish.address",
    () =>
      Effect.gen(function* () {
        for (const [listen, publish, says] of [
          ["0.0.0.0", undefined, "set publish.address"],
          ["::", undefined, "set publish.address"],
          ["0:0::0", undefined, "set publish.address"],
          [
            "37.27.63.112",
            "0.0.0.0",
            "publish.address 0.0.0.0 is every address",
          ],
          ["37.27.63.112", "::", "publish.address :: is every address"],
        ] as const) {
          const { file, loaded } = yield* load({
            ...config,
            listen: { address: listen, port: 8484, tls, callers: "callers" },
            ...(publish === undefined ? {} : { publish: { address: publish } }),
          });

          yield* guarded(path.dirname(file));

          const error = yield* Effect.flip(loaded);

          expect(error._tag, listen).toBe("Invalid");
          expect(error.message, listen).toContain(says);
        }

        const { file, loaded } = yield* load({
          ...config,
          listen: { address: "0.0.0.0", port: 8484, tls, callers: "callers" },
          publish: { address: "37.27.63.112" },
        });

        yield* guarded(path.dirname(file));

        expect((yield* loaded).publishAddress).toBe("37.27.63.112");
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

  it.effect(
    "a host's API port lies outside the machines' range, 10000-19999",
    () =>
      Effect.gen(function* () {
        for (const port of [9999, 20_000, 65_535]) {
          const { loaded } = yield* load({
            ...config,
            listen: { ...config.listen, port },
          });

          expect(yield* loaded, String(port)).toMatchObject({
            listen: { port },
          });
        }

        for (const port of [10_000, 14_000, 19_999]) {
          const linux = yield* load({
            ...config,
            listen: { ...config.listen, port },
          });

          const onMac = yield* load({
            ...mac,
            listen: { ...mac.listen, port },
          });

          for (const { loaded } of [linux, onMac]) {
            const error = yield* Effect.flip(loaded);

            expect(error._tag, String(port)).toBe("Invalid");
            expect(error.message, String(port)).toContain(
              "outside 10000-19999"
            );
          }
        }
      })
  );

  it.effect(
    "machinePorts moves the machines' range, which the API's port must still lie outside",
    () =>
      Effect.gen(function* () {
        const machinePorts = { first: 5000, last: 5099 };

        const moved = yield* load({
          ...config,
          listen: { ...config.listen, port: 15_000 },
          machinePorts,
        });

        const inside = yield* load({
          ...config,
          listen: { ...config.listen, port: 5050 },
          machinePorts,
        });

        const backwards = yield* load({
          ...config,
          machinePorts: { first: 5099, last: 5000 },
        });

        expect(yield* moved.loaded).toMatchObject({
          listen: { port: 15_000 },
          machinePorts,
        });
        expect((yield* Effect.flip(inside.loaded)).message).toContain(
          "outside 5000-5099"
        );
        expect((yield* Effect.flip(backwards.loaded))._tag).toBe("Invalid");
      })
  );

  it.effect(
    "machinePorts stays out of the ephemeral ports its box tells of, and nothing else",
    () =>
      Effect.gen(function* () {
        const macBox = {
          first: 49_152,
          last: 65_535,
          owner: "macOS's ephemeral ports",
        };

        const tuned = {
          first: 15_000,
          last: 15_999,
          owner: "this box's ephemeral ports, its ip_local_port_range",
        };

        for (const [box, first, last] of [
          [linuxDefault, 9000, 19_999],
          [linuxDefault, 32_000, 32_767],
          [linuxDefault, 61_000, 65_535],
          [macBox, 32_000, 49_151],
          [macBox, 20_000, 31_999],
          [linuxDefault, 20_000, 31_999],
          [linuxDefault, 19_999, 32_767],
          [tuned, 40_000, 49_999],
          [tuned, 10_000, 14_999],
        ] as const) {
          const { loaded } = yield* load(
            { ...config, machinePorts: { first, last } },
            box
          );

          expect(yield* loaded, `${box.owner} ${first}-${last}`).toMatchObject({
            machinePorts: { first, last },
          });
        }

        for (const [box, first, last, reserved] of [
          [
            linuxDefault,
            32_767,
            32_768,
            "32768-60999, Linux's default ephemeral ports",
          ],
          [
            linuxDefault,
            60_999,
            61_000,
            "32768-60999, Linux's default ephemeral ports",
          ],
          [
            linuxDefault,
            1,
            65_535,
            "32768-60999, Linux's default ephemeral ports",
          ],
          [
            tuned,
            10_000,
            19_999,
            "15000-15999, this box's ephemeral ports, its ip_local_port_range",
          ],
          [macBox, 49_151, 49_152, "49152-65535, macOS's ephemeral ports"],
          [macBox, 65_535, 65_535, "49152-65535, macOS's ephemeral ports"],
        ] as const) {
          const { loaded } = yield* load(
            { ...config, machinePorts: { first, last } },
            box
          );

          const error = yield* Effect.flip(loaded);

          expect(error._tag, `${box.owner} ${first}-${last}`).toBe("Invalid");
          expect(error.message, `${box.owner} ${first}-${last}`).toContain(
            `must stay out of ${reserved}`
          );
        }
      })
  );

  it.effect("an unknown key or a bad host ID is Invalid", () =>
    Effect.gen(function* () {
      for (const contents of [
        { ...config, labels: [] },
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

      const error = yield* Effect.flip(loadConfig(missing, linuxDefault)).pipe(
        Effect.provide(NodeServices.layer)
      );

      expect(error._tag).toBe("Invalid");
      expect(error.file).toBe(missing);
      expect(error.message).toContain(missing);
    })
  );
});
