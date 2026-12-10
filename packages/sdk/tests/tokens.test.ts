import { it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect } from "vite-plus/test";

import * as Client from "../src/client.ts";
import { isTailnetOrLoopback } from "../src/reach.ts";

describe("tokens", () => {
  describe("isTailnetOrLoopback", () => {
    it("takes the loopback and tailnet ranges, as IPv4, IPv6 and IPv4 mapped into IPv6, and nothing else", () => {
      const expected: ReadonlyArray<readonly [string, boolean]> = [
        ["127.0.0.1", true],
        ["127.255.255.254", true],
        ["126.255.255.255", false],
        ["128.0.0.1", false],
        ["100.64.0.0", true],
        ["100.127.255.255", true],
        ["100.63.255.255", false],
        ["100.128.0.0", false],
        ["10.0.0.5", false],
        ["203.0.113.7", false],
        ["0.0.0.0", false],
        ["::1", true],
        ["0:0:0:0:0:0:0:1", true],
        ["::2", false],
        ["::", false],
        ["fd7a:115c:a1e0::5", true],
        ["fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff", true],
        ["fd7a:115c:a1e1::5", false],
        ["fd7a:115c:a1df::5", false],
        ["2001:db8::1", false],
        ["::ffff:127.0.0.1", true],
        ["::ffff:7f00:1", true],
        ["::ffff:100.64.0.1", true],
        ["::ffff:6440:1", true],
        ["::ffff:100.128.0.1", false],
        ["::ffff:10.0.0.5", false],
        ["::ffff:203.0.113.7", false],
        ["::ffff:cb00:7107", false],
        ["::ffff:0.0.0.0", false],
        ["::127.0.0.1", false],
        ["localhost", false],
        ["127.1", false],
        ["::1%lo", false],
        ["2001:db8::ffff:7f00:1", false],
        ["1::ffff:127.0.0.1", false],
        ["fe80::ffff:6440:1", false],
        ["0:0:0:0:1:ffff:7f00:1", false],
        ["::ffff:0:1", false],
        ["::5:0:1", false],
        ["0:0:0:0:1:0:0:1", false],
        ["1::1", false],
        ["10.64.0.1", false],
        ["203.100.0.1", false],
        ["::ffff:10.64.0.1", false],
        ["fd7b:115c:a1e0::5", false],
        ["fd7a:115d:a1e0::5", false],
        ["2001:db8:a1e0::5", false],
        ["127.0.0.256", false],
        ["127.0.0.01", false],
        ["0127.0.0.1", false],
        ["127.0.0.1.1", false],
        ["127.0.0.x", false],
        ["::00001", false],
        ["::1g", false],
        ["0:0:0:0:0:0:0:0:1", false],
        ["0:0:0:0:0:0:0::1", false],
        ["0:0:0:0:0:0:1", false],
        ["::1::", false],
        ["0::1g", false],
        ["fd7a:115c:a1e0:0:0:0:1", false],
        ["0:0:0:0:0:0::1", true],
      ];

      for (const [address, takes] of expected) {
        expect(isTailnetOrLoopback(address), address).toBe(takes);
      }
    });
  });

  describe("tokenUrlRefusal", () => {
    it("lets a token go over https anywhere, and over http only to a tailnet or loopback IP", () => {
      for (const url of [
        "https://203.0.113.7:8585",
        "https://box.tailnet.ts.net",
        "http://127.0.0.1:8484",
        "http://127.255.0.9",
        "http://100.64.0.1:8484",
        "http://100.127.255.255",
        "http://[::1]:8484",
        "http://[fd7a:115c:a1e0::5]:8484",
      ]) {
        expect(Client.tokenUrlRefusal(url), url).toBeUndefined();
      }

      for (const url of [
        "http://203.0.113.7:8585",
        "http://100.63.255.255",
        "http://100.128.0.1",
        "http://10.0.0.5",
        "http://box.tailnet.ts.net",
        "http://localhost:8484",
        "http://127.0.0.1.evil.example",
        "http://[fd7a:115c:a1e1::1]",
        "http://[2001:db8::1]",
        "ftp://127.0.0.1",
        "not a url",
      ]) {
        expect(Client.tokenUrlRefusal(url), url).toBeDefined();
      }
    });

    it.effect(
      "Client.make refuses a token for an http URL a token may not cross, and takes one without",
      () =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(
            Client.make("http://203.0.113.7:8585", {
              token: Redacted.make("a".repeat(64)),
            })
          );

          expect(refused.message).toContain(
            "would cross the network in the clear"
          );

          yield* Client.make("http://203.0.113.7:8585");
        }).pipe(Effect.provide(FetchHttpClient.layer))
    );
  });
});
