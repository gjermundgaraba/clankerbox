import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { describe, expect } from "vite-plus/test";

import {
  callerInConstantTime,
  hashToken,
  mintToken,
  readCallers,
  requireToken,
} from "../src/serving.ts";
import type { Caller } from "../src/serving.ts";

const decodeRefusal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Action.Unauthenticated)
);

const answering = HttpRouter.add(
  "POST",
  "/api/ping",
  HttpServerResponse.text("pong")
);

const served = (callers: Effect.Effect<readonly Caller[]> | undefined) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          answering.pipe(
            Layer.provide(requireToken("control plane", callers).layer),
            Layer.provide(HttpServer.layerServices)
          ),
          { disableLogger: true }
        )
      ),
      (web) =>
        Effect.promise(async () => {
          await web.dispose();
        })
    ),
    (web) => (authorization?: string) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request("http://cbx.test/api/ping", {
            method: "POST",
            headers: authorization === undefined ? {} : { authorization },
          })
        );

        return { status: response.status, body: await response.text() };
      })
  );

const asking = (
  callers: readonly Caller[] | undefined,
  authorization?: string
) =>
  Effect.scoped(
    Effect.flatMap(
      served(callers === undefined ? undefined : Effect.succeed(callers)),
      (ask) => ask(authorization)
    )
  );

const callersOf = (...lines: string[]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* scratch;
      const file = `${dir}/callers`;

      yield* write(file, `${lines.join("\n")}\n`);

      return yield* readCallers(file);
    })
  );

const laptop = mintToken("caller", "laptop");
const orbs = mintToken("caller", "orbs");
const other = mintToken("caller", "smolvm-1");
const host = mintToken("host", "cp");

const sum = (bytes: Buffer) => bytes.reduce((total, byte) => total + byte, 0);

const token = (minted: typeof laptop) => Redacted.value(minted.token);

const hops = [token(laptop), token(host)];

layer(NodeServices.layer)((it) => {
  describe("requireToken", () => {
    it.effect(
      "with no callers configured, passes every request, as today",
      () =>
        Effect.gen(function* () {
          expect(yield* asking(undefined)).toStrictEqual({
            status: 200,
            body: "pong",
          });
        })
    );

    it.effect(
      "with callers configured and none of them left, refuses every request, a token's too",
      () =>
        Effect.gen(function* () {
          for (const authorization of [undefined, `Bearer ${token(laptop)}`]) {
            expect((yield* asking([], authorization)).status).toBe(401);
          }
        })
    );

    it.effect("passes each named caller's own token", () =>
      Effect.gen(function* () {
        const callers = yield* callersOf(laptop.line, orbs.line);

        for (const minted of [laptop, orbs]) {
          expect(
            (yield* asking(callers, `Bearer ${token(minted)}`)).status
          ).toBe(200);
        }
      })
    );

    it.effect(
      "refuses Unauthenticated a request with no token, an empty one, a wrong one, one prefix or one longer than a caller's, and another file's",
      () =>
        Effect.gen(function* () {
          const callers = yield* callersOf(laptop.line, orbs.line);
          const right = token(laptop);

          const sent = [
            undefined,
            "Bearer ",
            "Bearer",
            `Basic ${right}`,
            `Bearer ${"0".repeat(64)}`,
            `Bearer ${right.slice(0, 32)}`,
            `Bearer ${right.slice(0, 1)}`,
            `Bearer ${right}0`,
            `Bearer ${token(other)}`,
          ];

          for (const authorization of sent) {
            const answer = yield* asking(callers, authorization);

            expect(answer.status, authorization).toBe(401);
            expect(
              (yield* decodeRefusal(answer.body)).message,
              authorization
            ).toMatch(
              /takes (?:only a caller with a token|no caller with this token)/u
            );
          }
        })
    );
  });

  it.effect(
    "one middleware reads its callers at each request, so a caller taken away is refused from its next request",
    () =>
      Effect.gen(function* () {
        let taken = yield* callersOf(laptop.line, orbs.line);
        const ask = yield* served(Effect.sync(() => taken));

        expect((yield* ask(`Bearer ${token(laptop)}`)).status).toBe(200);

        taken = yield* callersOf(orbs.line);

        expect((yield* ask(`Bearer ${token(laptop)}`)).status).toBe(401);
        expect((yield* ask(`Bearer ${token(orbs)}`)).status).toBe(200);
      }).pipe(Effect.scoped)
  );

  describe("callerInConstantTime", () => {
    it.effect(
      "finds each caller by its own token, and no caller for an empty token, a prefix of one, or one of another file",
      () =>
        Effect.gen(function* () {
          const callers = yield* callersOf(laptop.line, orbs.line);
          const right = token(laptop);

          expect(callerInConstantTime(callers, right)?.name).toBe("laptop");
          expect(callerInConstantTime(callers, token(orbs))?.name).toBe("orbs");

          for (const presented of [
            "",
            right.slice(0, 63),
            right.slice(0, 1),
            token(other),
          ]) {
            expect(
              callerInConstantTime(callers, presented),
              presented
            ).toBeUndefined();
          }
        })
    );

    it("finds no caller whose hash differs from the token's in any one bit, at every bit of every byte, for a caller's token and a host's", () => {
      for (const right of hops) {
        const digest = Buffer.from(hashToken(right));

        for (const index of digest.keys()) {
          for (let bit = 0; bit < 8; bit += 1) {
            const near = Buffer.from(digest);

            near.writeUInt8(near.readUInt8(index) ^ (1 << bit), index);

            expect(
              callerInConstantTime([{ name: "near", hash: near }], right),
              `byte ${index}, bit ${bit}`
            ).toBeUndefined();
          }
        }

        expect(
          callerInConstantTime([{ name: "same", hash: digest }], right)?.name
        ).toBe("same");
      }
    });

    it("finds no caller whose hash holds the token's bytes in another order, for a caller's token and a host's", () => {
      for (const right of hops) {
        const digest = Buffer.from(hashToken(right));

        const permutations = [
          Buffer.from([...digest].toReversed()),
          ...[...digest.keys()].map((index) =>
            Buffer.concat([digest.subarray(index), digest.subarray(0, index)])
          ),
          ...[...digest.keys()].map((index) => {
            const next = (index + 1) % digest.length;
            const swapped = Buffer.from(digest);

            swapped.writeUInt8(digest.readUInt8(next), index);
            swapped.writeUInt8(digest.readUInt8(index), next);

            return swapped;
          }),
        ].filter((near) => !near.equals(digest));

        expect(permutations.length).toBeGreaterThan(32);

        for (const near of permutations) {
          expect(
            callerInConstantTime([{ name: "near", hash: near }], right),
            near.toString("hex")
          ).toBeUndefined();
        }
      }
    });

    it("finds no caller whose hash has the token's byte sum but other bytes, for a caller's token and a host's", () => {
      for (const right of hops) {
        const digest = Buffer.from(hashToken(right));

        const sameSum = [...digest.keys()].flatMap((raised) => {
          const lowered = [...digest.keys()].find(
            (index) => index !== raised && digest.readUInt8(index) > 0
          );

          if (digest.readUInt8(raised) === 255 || lowered === undefined) {
            return [];
          }

          const moved = Buffer.from(digest);

          moved.writeUInt8(digest.readUInt8(raised) + 1, raised);
          moved.writeUInt8(digest.readUInt8(lowered) - 1, lowered);

          return [moved];
        });

        expect(sameSum.length).toBeGreaterThan(16);

        for (const near of sameSum) {
          expect(sum(near), near.toString("hex")).toBe(sum(digest));
          expect(near.equals(digest)).toBe(false);
          expect(
            callerInConstantTime([{ name: "near", hash: near }], right),
            near.toString("hex")
          ).toBeUndefined();
        }
      }
    });

    it("finds no caller for a token that differs from its own in any one character, its prefix's included, or holds its digits under the other hop's prefix or none, for a caller's token and a host's", () => {
      for (const right of hops) {
        const callers = [{ name: "laptop", hash: hashToken(right) }];

        expect(callerInConstantTime(callers, right)?.name).toBe("laptop");

        const prefix = right.startsWith("cbxh_") ? "cbxh_" : "cbx_";
        const digits = right.slice(prefix.length);

        const near = [
          ...Array.from(
            { length: right.length },
            (_, index) =>
              `${right.slice(0, index)}${right[index] === "0" ? "1" : "0"}${right.slice(index + 1)}`
          ),
          `${prefix === "cbx_" ? "cbxh_" : "cbx_"}${digits}`,
          digits,
        ];

        for (const presented of near) {
          expect(
            callerInConstantTime(callers, presented),
            presented
          ).toBeUndefined();
        }
      }
    });
  });

  describe("mintToken", () => {
    it("mints its hop's prefix and 64 hex digits, no two tokens alike, and no 8 bytes repeated in or across 4096 of them", () => {
      for (const [kind, prefix] of [
        ["caller", "cbx_"],
        ["host", "cbxh_"],
      ] as const) {
        const minted = Array.from({ length: 4096 }, () =>
          Redacted.value(mintToken(kind, "laptop").token)
        );

        const blocks = minted.flatMap(
          (minting) => minting.slice(prefix.length).match(/.{16}/gu) ?? []
        );

        expect(
          minted.filter(
            (minting) =>
              !minting.startsWith(prefix) ||
              !/^[0-9a-f]{64}$/u.test(minting.slice(prefix.length))
          )
        ).toStrictEqual([]);
        expect(new Set(minted).size).toBe(4096);
        expect(new Set(blocks).size).toBe(4096 * 4);
      }
    });
  });

  describe("readCallers", () => {
    it.effect(
      "refuses a token in place of its hash, a name twice, a hash twice, a bad name, and a file naming no one",
      () =>
        Effect.gen(function* () {
          const hash = laptop.line.split(" ")[1]!;

          const refused = [
            [[`laptop ${token(laptop)}`], "holds a token, not its SHA-256"],
            [[`laptop ${token(host)}`], "holds a token, not its SHA-256"],
            [[`laptop ${hash}x`], "not 64 lowercase hex"],
            [[`laptop ${hash.toUpperCase()}`], "not 64 lowercase hex"],
            [
              [laptop.line, `laptop ${orbs.line.split(" ")[1]!}`],
              "named twice",
            ],
            [[laptop.line, `orbs ${hash}`], "another caller's too"],
            [[`my/laptop ${hash}`], "isn't letters"],
            [[`laptop`], "each line is"],
            [["# nobody"], "names no caller"],
          ] as const;

          for (const [lines, says] of refused) {
            const error = yield* Effect.flip(callersOf(...lines));

            expect(error.message, says).toContain(says);
          }
        })
    );
  });
});
