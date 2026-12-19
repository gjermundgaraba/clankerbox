import path from "node:path";

import { callerInConstantTime, readCallers } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Layer, Redacted } from "effect";
import { Command } from "effect/cli";
import { TestConsole } from "effect/testing";
import { expect } from "vite-plus/test";

import {
  addCaller,
  token as tokenCommand,
} from "../../src/composition/token.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "token add prints one credential of the chosen kind and stores only its hash",
    () =>
      Effect.gen(function* () {
        for (const kind of ["caller", "host"] as const) {
          const file = path.join(yield* scratch, "callers");

          const printed = yield* Command.runWith(tokenCommand, {
            version: "test",
          })(["add", "laptop", "--kind", kind, "--callers", file]).pipe(
            Effect.andThen(TestConsole.logLines),
            Effect.provide(Layer.fresh(TestConsole.layer))
          );

          expect(printed).toHaveLength(1);
          const secret = String(printed[0]);
          expect(secret).toMatch(
            kind === "caller" ? /^cbx_[0-9a-f]{64}$/u : /^cbxh_[0-9a-f]{64}$/u
          );
          expect(
            callerInConstantTime(yield* readCallers(file), secret)?.name
          ).toBe("laptop");
          expect(yield* read(file)).not.toContain(secret);
        }
      })
  );
  it.effect(
    "token add keeps what the file held, a last line without its newline and comments included",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const commented = path.join(dir, "commented");
        const unended = path.join(dir, "unended");

        yield* write(commented, "# the laptops\n");
        yield* addCaller(commented, "laptop", "caller");

        const first = yield* addCaller(unended, "laptop", "caller");
        const kept = yield* read(unended);

        yield* write(unended, kept.trimEnd());
        yield* addCaller(unended, "orbs", "caller");

        expect(yield* read(commented)).toMatch(
          /^# the laptops\nlaptop [0-9a-f]{64}\n$/u
        );
        expect(
          (yield* readCallers(unended)).map(({ name }) => name)
        ).toStrictEqual(["laptop", "orbs"]);
        expect(
          callerInConstantTime(
            yield* readCallers(unended),
            Redacted.value(first)
          )?.name
        ).toBe("laptop");
      })
  );

  it.effect(
    "token add refuses a name the file already holds, one a callers file can't, or a SHA-256 or token given as a name, and changes nothing",
    () =>
      Effect.gen(function* () {
        const file = path.join(yield* scratch, "callers");

        yield* addCaller(file, "laptop", "caller");

        const before = yield* read(file);

        const refusal = (name: string) =>
          Effect.match(addCaller(file, name, "caller"), {
            onFailure: ({ message }) => message,
            onSuccess: () => expect.fail("accepted an invalid caller name"),
          });

        expect(yield* refusal("laptop")).toContain("already names laptop");
        expect(yield* refusal("my laptop")).toContain(
          "the name my laptop isn't"
        );

        const hash = "ab".repeat(32);

        for (const secret of [hash, `cbx_${hash}`]) {
          const message = yield* refusal(secret);
          expect(message).toContain("not a name");
          expect(message).not.toContain(secret);
        }

        expect(yield* read(file)).toBe(before);
      })
  );
  it.effect("token adds run at once each keep their line", () =>
    Effect.gen(function* () {
      const file = path.join(yield* scratch, "callers");
      const names = Array.from({ length: 8 }, (_, index) => `laptop-${index}`);

      yield* addCaller(file, "first", "caller");

      const tokens = yield* Effect.forEach(
        names,
        (name) => addCaller(file, name, "caller"),
        {
          concurrency: "unbounded",
        }
      );

      const callers = yield* readCallers(file);

      expect(callers.map(({ name }) => name).toSorted()).toStrictEqual(
        ["first", ...names].toSorted()
      );
      expect(
        tokens.map(
          (token) => callerInConstantTime(callers, Redacted.value(token))?.name
        )
      ).toStrictEqual(names);
    })
  );
});
