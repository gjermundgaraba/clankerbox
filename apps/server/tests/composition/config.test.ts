import path from "node:path";

import { mintToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { operatorKey } from "@gjermundgaraba/clankerbox-sdk/testing/keys";
import { Effect, Redacted } from "effect";
import type { Schema } from "effect";
import { expect } from "vite-plus/test";

import { loadConfig } from "../../src/composition/config.ts";
import { defaultFailedRowsLast, defaultRecheck } from "../../src/settings.ts";

const config = {
  listen: { socket: "server.sock" },
  stateDir: "state",
  authorizedKeys: "id.pub",
  hosts: [
    { id: "linux", socket: "linux.sock" },
    { id: "mac", socket: "mac.sock", draining: true },
  ],
};

const load = (contents: Schema.Json, keys = `${operatorKey}\n`) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const file = path.join(dir, "server.json");

    yield* write(path.join(dir, "id.pub"), keys);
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
    "a server config resolves its state dir and authorized keys against its own directory, and a host drains only when it says so",
    () =>
      Effect.gen(function* () {
        const { file, loaded } = yield* load(config);

        expect(yield* loaded).toStrictEqual({
          listen: { socket: path.resolve(file, "../server.sock") },
          stateDir: path.join(file, "..", "state"),
          hosts: [
            {
              id: "linux",
              socket: path.resolve(file, "../linux.sock"),
              draining: false,
            },
            {
              id: "mac",
              socket: path.resolve(file, "../mac.sock"),
              draining: true,
            },
          ],
          recheck: defaultRecheck,
          failedRowsLast: defaultFailedRowsLast,
          authorizedKeys: `${operatorKey}\n`,
          hookTimeoutSeconds: 120,
        });
      })
  );

  it.effect("a server config's hookTimeout is in seconds", () =>
    Effect.gen(function* () {
      const { loaded } = yield* load({ ...config, hookTimeout: 45 });

      expect((yield* loaded).hookTimeoutSeconds).toBe(45);
    })
  );

  it.effect(
    "a server config whose authorizedKeys holds a private key is refused",
    () =>
      Effect.gen(function* () {
        const secret = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ";

        const { file, loaded } = yield* load(
          config,
          `-----BEGIN OPENSSH PRIVATE KEY-----\n${secret}\n-----END OPENSSH PRIVATE KEY-----\n`
        );

        const error = yield* Effect.flip(loaded);
        const keys = path.join(file, "..", "id.pub");

        expect([error._tag, error.file]).toStrictEqual(["Invalid", keys]);
        expect(error.message).toContain(
          `authorized keys ${keys}: each line that isn't blank is a public key`
        );
        expect(error.message).not.toContain(secret);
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

  it.effect("a host listed twice is Invalid, naming it", () =>
    Effect.gen(function* () {
      const { file, loaded } = yield* load({
        ...config,
        hosts: [
          { id: "linux", socket: "a" },
          { id: "linux", socket: "b" },
        ],
      });

      const error = yield* Effect.flip(loaded);

      expect([error._tag, error.file]).toStrictEqual(["Invalid", file]);
      expect(error.message).toContain("host linux is listed twice");
    })
  );

  it.effect(
    "a config that isn't one is Invalid and names its file: bad JSON, a wrong field, an unknown one",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const unparsed = path.join(dir, "broken.json");

        yield* write(unparsed, "{");

        const contents: readonly Schema.Json[] = [
          { ...config, listen: { ...config.listen, port: 0 } },
          { ...config, listen: { ...config.listen, address: "0.0.0.0" } },
          { ...config, listen: { ...config.listen, port: 65_536 } },
          { ...config, hosts: [{ id: "not a host id", socket: "a" }] },
          { ...config, hosts: [{ id: "linux" }] },
          { listen: config.listen, hosts: config.hosts },
          {
            listen: config.listen,
            stateDir: config.stateDir,
            hosts: config.hosts,
          },
          { ...config, authorizedKeys: "missing.pub" },
          { ...config, recheck: 30 },
          { ...config, hookTimeout: 0 },
          { ...config, hookTimeout: 1.5 },
          { ...config, hookTimeout: "2m" },
          { ...config, hosts: [{ ...config.hosts[0], kind: "linux" }] },
        ];

        const errors = [
          yield* Effect.flip(loadConfig(unparsed)),
          ...(yield* Effect.forEach(contents, (each) =>
            Effect.flatMap(load(each), ({ loaded }) => Effect.flip(loaded))
          )),
        ];

        expect(errors.map(({ _tag }) => _tag)).toStrictEqual(
          errors.map(() => "Invalid")
        );
        expect(errors.map(({ file }) => file === undefined)).not.toContain(
          true
        );
      })
  );

  it.effect(
    "even loopback needs TLS and a nonempty callers file; host URLs need HTTPS and a token",
    () =>
      Effect.gen(function* () {
        const address = { address: "127.0.0.1", port: 8585 };
        const tls = { cert: "cert.pem", key: "key.pem" };
        const listen = { ...address, tls, callers: "callers" };

        const host = {
          id: "linux",
          url: "https://127.0.0.1:8484",
          token: "linux.token",
        };

        const token = mintToken("host", "plane");

        const { file, loaded } = yield* load({
          ...config,
          listen,
          hosts: [host],
        });

        const dir = path.dirname(file);
        yield* guarded(dir);
        yield* write(
          path.join(dir, "linux.token"),
          Redacted.value(token.token)
        );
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
          hosts: [{ ...host, token: token.token }],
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

        for (const invalid of [
          { id: "linux", url: host.url },
          { ...host, url: "http://127.0.0.1" },
        ]) {
          const result = yield* load({ ...config, hosts: [invalid] });
          yield* write(
            path.resolve(result.file, "../linux.token"),
            Redacted.value(token.token)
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
