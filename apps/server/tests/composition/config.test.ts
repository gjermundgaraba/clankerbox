import path from "node:path";

import { mintToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import type { Schema } from "effect";
import { expect } from "vite-plus/test";

import { loadConfig, loadStateDir } from "../../src/composition/config.ts";
import { defaultFailedRowsLast, defaultRecheck } from "../../src/settings.ts";

const config = {
  listen: { socket: "server.sock" },
  stateDir: "state",
};

const load = (contents: Schema.Json) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const file = path.join(dir, "server.json");

    yield* write(file, JSON.stringify(contents));

    return { file, loaded: loadConfig(file) };
  });

const guarded = (dir: string) =>
  Effect.gen(function* () {
    yield* write(path.join(dir, "cert.pem"), "a certificate");
    yield* write(path.join(dir, "key.pem"), "a key");
  });

layer(NodeServices.layer)((it) => {
  it.effect(
    "a server config resolves its socket and state directory relative to the file",
    () =>
      Effect.gen(function* () {
        const { file, loaded } = yield* load(config);

        expect(yield* loaded).toStrictEqual({
          listen: { socket: path.resolve(file, "../server.sock") },
          stateDir: path.join(file, "..", "state"),
          idleStopSeconds: undefined,
          recheck: defaultRecheck,
          failedRowsLast: defaultFailedRowsLast,
        });
      })
  );

  it.effect("an absolute state dir stays as it is", () =>
    Effect.gen(function* () {
      const { loaded } = yield* load({
        ...config,
        stateDir: "/var/clankerbox",
      });

      expect((yield* loaded).stateDir).toBe("/var/clankerbox");
    })
  );

  it.effect(
    "a config that isn't one is Invalid and names its file: bad JSON, a wrong field, an unknown one",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const unparsed = path.join(dir, "broken.json");

        yield* write(unparsed, "{");

        const tcp = {
          address: "127.0.0.1",
          host: "machines.example.com",
          firstPort: 20_000,
          lastPort: 30_000,
        };

        const http = {
          address: tcp.address,
          port: tcp.firstPort,
          domain: "guest.test",
          cert: "cert.pem",
          key: "key.pem",
        };

        const contents: readonly Schema.Json[] = [
          { ...config, listen: { ...config.listen, port: 0 } },
          { ...config, listen: { ...config.listen, address: "0.0.0.0" } },
          { ...config, listen: { ...config.listen, port: 65_536 } },
          { ...config, hosts: [{ id: "linux", socket: "linux.sock" }] },
          { listen: config.listen },
          { ...config, authorizedKeys: "id.pub" },
          { ...config, idleStopSeconds: 0 },
          { ...config, idleStopSeconds: 1.5 },
          { ...config, idleStopSeconds: Number.MAX_SAFE_INTEGER },
          { ...config, recheck: 30 },
          { ...config, publish: { tcp: { ...tcp, firstPort: 0 } } },
          { ...config, publish: { tcp: { ...tcp, lastPort: 1234 } } },
          { ...config, publish: { tcp, http } },
          { ...config, publish: { http: { ...http, domain: "127.0.0.1" } } },
          { ...config, hookTimeout: 45 },
        ];

        for (const { file, loaded } of [
          { file: unparsed, loaded: loadConfig(unparsed) },
          ...(yield* Effect.forEach(contents, load)),
        ]) {
          yield* guarded(path.dirname(file));
          expect(yield* Effect.flip(loaded)).toMatchObject({
            _tag: "Invalid",
            file,
          });
        }
      })
  );

  it.effect(
    "loopback still needs TLS and a nonempty callers file to serve, but not to manage membership",
    () =>
      Effect.gen(function* () {
        const address = { address: "127.0.0.1", port: 8585 };
        const tls = { cert: "cert.pem", key: "key.pem" };
        const listen = { ...address, tls, callers: "callers" };

        const { file, loaded } = yield* load({ ...config, listen });
        const dir = path.dirname(file);
        expect(yield* loadStateDir(file)).toBe(path.join(dir, "state"));

        yield* guarded(dir);
        yield* write(path.join(dir, "callers"), "");
        expect((yield* Effect.flip(loaded))._tag).toBe("Invalid");
        yield* write(
          path.join(dir, "callers"),
          mintToken("caller", "cli").line
        );
        expect(yield* loaded).toMatchObject({
          listen: {
            ...address,
            tls: { cert: "a certificate", key: "a key" },
            callers: [{ name: "cli" }],
          },
        });

        for (const invalid of [
          address,
          { ...address, address: "100.64.0.10" },
          { ...address, address: "10.0.0.1" },
          { ...address, address: "::1" },
          { ...address, tls },
          { ...address, callers: "callers" },
          { ...listen, socket: "local" },
        ]) {
          const result = yield* load({ ...config, listen: invalid });
          yield* guarded(path.dirname(result.file));
          yield* write(
            path.resolve(result.file, "../callers"),
            mintToken("caller", "cli").line
          );
          expect((yield* Effect.flip(result.loaded)).file).toBe(result.file);
        }
      })
  );

  it.effect("a config that can't be read is Invalid and names its file", () =>
    Effect.gen(function* () {
      const file = path.join(yield* scratch, "missing.json");
      const error = yield* Effect.flip(loadConfig(file));

      expect([error._tag, error.file]).toStrictEqual(["Invalid", file]);
      expect(error.message).toContain("couldn't read server config");
    })
  );
});
