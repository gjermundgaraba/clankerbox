import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  chmod,
  scratch,
  symlink,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { expect } from "vite-plus/test";

import { loadConfig } from "../../src/composition/config.ts";

const image =
  "registry.example/ubuntu@sha256:0000000000000000000000000000000000000000000000000000000000000000";

const macImage =
  "registry.example/macos@sha256:0000000000000000000000000000000000000000000000000000000000000000";

const config = {
  id: "smolvm",
  controlPlane: { url: "https://plane.test:8484/cluster-a" },
  stateDir: "state",
  bases: { ubuntu: image },
  runtime: { smolvm: { prefix: "/opt/smolvm" } },
};

const load = (contents: Schema.Json) =>
  Effect.gen(function* () {
    const file = path.join(yield* scratch, "host.json");

    yield* write(file, JSON.stringify(contents));

    return { file, loaded: loadConfig(file) };
  });

const mac = {
  id: "tart",
  controlPlane: { socket: "plane.sock" },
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
          controlPlane: config.controlPlane,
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

  it.effect(
    "a Tart host resolves the socket in its private directory before enrollment",
    () =>
      Effect.gen(function* () {
        const { file, loaded } = yield* load({
          ...mac,
          controlPlane: { socket: "local/plane.sock" },
        });

        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* scratch);

        yield* symlink(dir, path.resolve(file, "../local"));

        expect(yield* loaded).toMatchObject({
          id: "tart",
          controlPlane: { socket: path.join(dir, "plane.sock") },
          stateDir: path.join(file, "..", "state"),
          bases: new Map([["macos", macImage]]),
          runtime: {
            name: "tart",
            settings: {
              binary: "/opt/tart/2.42.0/tart.app/Contents/MacOS/tart",
            },
          },
        });
        yield* chmod(dir, 0o755);
        expect((yield* Effect.flip(loaded)).file).toBe(file);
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
    "the host accepts one control plane address and never prints rejected credentials",
    () =>
      Effect.gen(function* () {
        for (const controlPlane of [
          { url: "http://plane.test" },
          { url: "https://plane.test:bad-port" },
          { url: "https://do-not-print@plane.test" },
          { url: "https://plane.test/?do-not-print" },
          { url: "https://plane.test/#do-not-print" },
          { url: "https://plane.test?" },
          { url: "https://plane.test#" },
          { ...mac.controlPlane, ...config.controlPlane },
          { ...config.controlPlane, token: "do-not-print" },
        ]) {
          const { file, loaded } = yield* load({ ...config, controlPlane });
          const error = yield* Effect.flip(loaded);

          expect(error.file).toBe(file);
          expect(error.message).not.toContain("do-not-print");
        }
      })
  );

  it.effect("an unknown key or a bad host ID is Invalid", () =>
    Effect.gen(function* () {
      for (const contents of [
        { ...config, listen: { socket: "host.sock" } },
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
