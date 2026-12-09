import { it } from "@effect/vitest";
import { Invalid, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { describe, expect } from "vite-plus/test";

import { versionCheck } from "../src/serving.ts";

const decodeInvalid = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Invalid)
);

const answering = HttpRouter.add(
  "POST",
  "/api/ping",
  HttpServerResponse.text("pong")
);

const asking = (headers: Record<string, string>, own?: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        answering.pipe(
          Layer.provide(versionCheck("control plane", own).layer),
          Layer.provide(HttpServer.layerServices)
        ),
        { disableLogger: true }
      )
    ),
    (web) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request("http://cbx.test/api/ping", { method: "POST", headers })
        );

        return { status: response.status, body: await response.text() };
      }),
    (web) =>
      Effect.promise(async () => {
        await web.dispose();
      })
  );

describe("release", () => {
  it.effect(
    "a control plane of 0.41 refuses a 0.40.1 caller, and one of 0.40.1 a caller of 0.41, before its handler runs",
    () =>
      Effect.gen(function* () {
        const older = yield* asking({ [versionHeader]: "0.40.1" }, "0.41.0");
        const newer = yield* asking({ [versionHeader]: "0.41.0" }, "0.40.1");

        expect([older.status, newer.status]).toStrictEqual([400, 400]);
        expect((yield* decodeInvalid(older.body)).message).toBe(
          "this control plane runs clankerbox 0.41.0 and the caller is 0.40.1; their major.minor must match"
        );
        expect((yield* decodeInvalid(newer.body)).message).toBe(
          "this control plane runs clankerbox 0.40.1 and the caller is 0.41.0; their major.minor must match"
        );
      })
  );
});
