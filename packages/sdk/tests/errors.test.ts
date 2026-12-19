import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { describe, expect } from "vite-plus/test";

import {
  Capacity,
  CheckFailed,
  Held,
  Conflict,
  HostError,
  Internal,
  Invalid,
  located,
  NotFound,
  NotOffered,
  retryable,
  Busy,
  Unavailable,
} from "../src/index.ts";

const wire = Schema.fromJsonString(HostError);

const encode = Schema.encodeEffect(HostError);

describe("errors", () => {
  it("retryable follows the tag", () => {
    const message = "m";

    expect(retryable(new Invalid({ message }))).toBe(false);
    expect(retryable(new NotFound({ message }))).toBe(false);
    expect(retryable(new NotOffered({ message, base: "fedora" }))).toBe(false);
    expect(retryable(new Capacity({ message }))).toBe(true);
    expect(retryable(new Internal({ message }))).toBe(false);
  });

  it("a taken name and a competing request are not retryable", () => {
    expect(retryable(new Held({ message: "m", next: "releaseOrForce" }))).toBe(
      false
    );
    expect(retryable(new CheckFailed({ message: "m" }))).toBe(false);
    expect(retryable(new Conflict({ message: "m" }))).toBe(false);
    expect(retryable(new Busy({ message: "m", operationId: "op" }))).toBe(
      false
    );
  });

  it("Unavailable is retryable for a read and not for a mutation", () => {
    expect(retryable(new Unavailable({ message: "m", readOnly: true }))).toBe(
      true
    );
    expect(retryable(new Unavailable({ message: "m", readOnly: false }))).toBe(
      false
    );
  });

  it("located keeps what an error already names and adds what it doesn't", () => {
    const error = new NotFound({ message: "m", id: "dev" });

    expect(
      located(error, { action: "getMachine", id: "other", made: "new" })
    ).toMatchObject({ action: "getMachine", id: "dev", made: "new" });
  });

  it.effect.prop(
    "every host error survives the wire and a row's JSON with each of its fields",
    { error: HostError },
    ({ error }) =>
      Effect.gen(function* () {
        const sent = yield* Schema.encodeEffect(wire)(error);
        const received = yield* Schema.decodeEffect(wire)(sent);

        expect(received).toBeInstanceOf(error.constructor);
        expect(yield* encode(received)).toStrictEqual(yield* encode(error));
      })
  );
});
