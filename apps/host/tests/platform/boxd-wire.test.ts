import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import { credentials, Server, ServerCredentials, status } from "@grpc/grpc-js";
import type { handleUnaryCall } from "@grpc/grpc-js";
import { Effect, FileSystem } from "effect";

import { fromClients } from "../../src/platform/boxd/api.ts";
import { connect } from "../../src/platform/boxd/wire.ts";

const source = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const organization = "org-example";
const instance = "cbx-guest";

// Encoded with https://github.com/boxd-sh/sdk/blob/ff7d49358ab828dc26141fa58e72adb4f3587014/proto/api.proto
const machine =
  "CiQyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIqB1J1bm5pbmc4gICAgJADeAGAAYCAgIAQugELb3JnLWV4YW1wbGXCASwKBGZvcmsiJDExMTExMTExLTExMTEtNDExMS04MTExLTExMTExMTExMTExMdABAZICFwoMY2J4LWluc3RhbmNlEgdtdXRhYmxlmgIbCAEiFwoMY2J4LWluc3RhbmNlEgdyZW5hbWVkogIdCAEiGQoMY2J4LWluc3RhbmNlEgljYngtZ3Vlc3TIAgHSAgNueWPaAgVsaW51eA==";

const explicit =
  "CjUoATokMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyUAFaAm9uYgVwcm94eQ==";

const inherited =
  "CjUoATokMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMjIyUAFaAm9uYgVwcm94eQo4KAA6JDIyMjIyMjIyLTIyMjItNDIyMi04MjIyLTIyMjIyMjIyMjIyMlABWgdpbmhlcml0YgNvcmc=";

const fork =
  "CiQxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTESDWNieC1jYngtZ3Vlc3QaBCoCCAAwAToZCgxjYngtaW5zdGFuY2USCWNieC1ndWVzdEAA";

it.effect(
  "reads immutable Boxd provenance, requires private routes and never replays a lost fork",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const address = `unix:${yield* fs.makeTempDirectoryScoped()}/s`;

      const server = yield* Effect.acquireRelease(
        Effect.sync(() => new Server()),
        (s) =>
          Effect.sync(() => {
            s.forceShutdown();
          })
      );

      const answer = (name: string, handler: handleUnaryCall<Buffer, string>) =>
        server.register<Buffer, string>(
          `/boxd.api.v1.BoxdApi/${name}`,
          handler,
          (response) => Buffer.from(response, "base64"),
          (request) => request,
          "unary"
        );

      const requests: string[] = [];
      let proxies = explicit;
      let ports = "";
      let signIn = "CAE=";
      let missing = false;

      answer("Whoami", (_, send) => {
        send(null, "CgZtZW1iZXI=");
      });
      answer("GetOrgMachineLimit", (_, send) => {
        send(null, "CgtvcmctZXhhbXBsZRhkIAQ=");
      });
      answer("GetOrgProxyAuthDefault", (_, send) => {
        send(null, signIn);
      });

      const inventory = Buffer.concat([
        Buffer.from(
          "ChS6AQtvcmctZXhhbXBsZdICA255YwoSugEJb3JnLW90aGVy0gIDbnlj",
          "base64"
        ),
        Buffer.from([18, 128, 128, 128, 2]),
        Buffer.alloc(4 * 1024 * 1024),
      ]).toString("base64");

      answer("ListVms", (_, send) => {
        send(null, inventory);
      });
      let tainted: string | undefined;
      answer("ListOrgs", (_, send) => {
        send(null, "ChIKCW9yZy1vdGhlciIFb3RoZXIKFAoLb3JnLWV4YW1wbGUiBWNsZWFu");
      });
      answer("ListVars", ({ request }, send) => {
        send(
          null,
          request.toString("base64") === tainted
            ? "ChcKBFRFU1QSBnNlY3JldBoHcHJpdmF0ZQ=="
            : ""
        );
      });
      answer("ListExposedPorts", (_, send) => {
        send(null, ports);
      });
      answer("ListProxies", (_, send) => {
        send(null, proxies);
      });
      answer("GetVm", (_, send) => {
        if (missing) {
          send({ code: status.NOT_FOUND });
        } else {
          send(null, machine);
        }
      });
      answer("ForkVm", ({ request }, send) => {
        requests.push(request.toString("base64"));
        send({ code: status.UNAVAILABLE, details: "do not expose" });
      });
      yield* Effect.callback<undefined, Error>((resume) => {
        server.bindAsync(
          address,
          ServerCredentials.createInsecure(),
          (error) => {
            resume(error ? Effect.fail(error) : Effect.undefined);
          }
        );
      });

      const client = yield* connect(address, credentials.createInsecure());

      const api = yield* fromClients(
        { organization, region: "nyc" },
        client,
        client,
        yield* connect(address, credentials.createInsecure(), "inventory")
      );

      assert.strictEqual(
        api.account,
        JSON.stringify([organization, "member", "nyc"])
      );
      assert.deepStrictEqual(yield* api.quota, { limit: 100, used: 1 });
      assert.deepStrictEqual(yield* api.get(id), {
        id,
        source,
        instance,
        state: "running",
        cpu: 1,
        diskGiB: 100,
        memoryMiB: 4096,
        owned: true,
        private: true,
        timersOff: true,
      });
      yield* api.check(id);
      proxies = inherited;
      yield* Effect.flip(api.check(id));
      proxies = explicit;
      ports = "CgA=";
      yield* Effect.flip(api.check(id));
      ports = "";

      for (const scope of ["CgVjbGVhbhIGc2VjcmV0", "CgASBnNlY3JldA=="]) {
        tainted = scope;
        assert.isTrue(yield* Effect.isFailure(api.check(id)));
      }

      tainted = undefined;
      signIn = "";
      yield* Effect.flip(api.check(id));
      missing = true;
      assert.isUndefined(yield* api.get(id));

      const failure = yield* Effect.flip(api.fork(source, instance));
      assert.notInclude(failure.message, "do not expose");
      assert.deepStrictEqual(requests, [fork]);
    }).pipe(Effect.provide(NodeFileSystem.layer))
);
