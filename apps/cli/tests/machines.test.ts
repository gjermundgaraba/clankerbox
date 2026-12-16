import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Machine, outputLimit } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Schema, Stdio, Stream } from "effect";
import { expect } from "vite-plus/test";

import {
  capture,
  cli,
  decodeJsonError,
  setUp,
  sizes,
  writeConfig,
} from "./support.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "create and machines take repeated --label flags and get shows the labels",
    () =>
      Effect.gen(function* () {
        const { run } = yield* setUp();
        yield* run(["create", "other", ...sizes, "--label", "app=api"]);
        yield* run([
          "create",
          "dev",
          ...sizes,
          "--label",
          "app=web",
          "--label",
          "env=ci",
        ]);
        const got = yield* run(["get", "dev"]);
        const web = yield* run(["machines", "--label", "app=web", "--json"]);

        const none = yield* run([
          "machines",
          "--label",
          "env=qa",
          "--label",
          "app=web",
        ]);

        expect(got.stdout).toMatch(/^LABELS\s+app=web env=ci$/mu);

        const { machines } = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({ machines: Schema.Array(Machine) })
          )
        )(web.stdout, { onExcessProperty: "error" });

        expect(machines.map(({ id }) => id)).toStrictEqual(["dev"]);
        expect(none.stderr).toBe("clankerbox: no machines to list");
        expect(
          JSON.parse((yield* run(["machines", "--json"])).stdout)
        ).toMatchObject({ machines: [{ id: "other" }, { id: "dev" }] });
      })
  );

  it.effect(
    "create reports invalid names, conflicting inputs and missing flags",
    () =>
      Effect.gen(function* () {
        const config = yield* writeConfig(yield* scratch);

        for (const [args, why] of [
          [["linux_dev", ...sizes], "linux_dev"],
          [
            ["box", "--template", "web", "--base", "ubuntu"],
            "--template takes no --base",
          ],
          [["box", "--base", "ubuntu"], "--runtime: missing; --size: missing"],
          [
            ["box", "--size", "medium"],
            "give --template, or --base with --runtime and --size",
          ],
          [["box", "--template", "web@x"], "--template:"],
        ] as const) {
          const result = yield* cli([
            "create",
            ...args,
            "--json",
            "--config",
            config,
          ]);

          expect(result.code).toBe(1);
          const { error } = decodeJsonError(result.stdout);
          expect(error).toMatchObject({
            tag: "Invalid",
            retryable: false,
          });
          expect(error.message).toContain(why);
        }
      })
  );

  it.effect(
    "exec rejects malformed stdin and missing or invalid environment names",
    () =>
      Effect.gen(function* () {
        const config = yield* writeConfig(yield* scratch);

        const stdio = Stdio.layerTest({
          stdin: Stream.make(Uint8Array.of(0xff)),
        });

        for (const [args, why] of [
          [["--stdin"], "stdin isn't UTF-8 text"],
          [["--env", "1BAD=x"], '"1BAD"'],
          [["--env", "TOKEN"], "this environment, which doesn't set it"],
        ] as const) {
          const result = yield* cli(
            ["exec", "--config", config, ...args, "dev", "--", "true"],
            { stdio }
          );

          expect(result.code).toBe(1);
          expect(result.stderr).toContain(why);
        }
      })
  );

  it.effect(
    "exec warns when it prints only the tail of a command's output",
    () =>
      Effect.gen(function* () {
        const { config, run } = yield* setUp();
        yield* run(["create", "dev", ...sizes]);
        const { stdio, output } = capture();

        const result = yield* cli(
          [
            "exec",
            "--config",
            config,
            "dev",
            "--",
            "sh",
            "-c",
            `printf '%${outputLimit}sTAIL' ''`,
          ],
          { stdio }
        );

        expect(result.code).toBe(0);
        expect(output().trim()).toBe("TAIL");
        expect(result.stderr).toContain(`last ${outputLimit} characters`);
      })
  );

  it.effect(
    "an unavailable control plane reports a retryable read, not an empty list",
    () =>
      Effect.gen(function* () {
        const { run, crash, url } = yield* setUp();
        yield* crash;
        const text = yield* run(["machines"]);
        const json = yield* run(["machines", "--json"]);
        expect(text).toMatchObject({ code: 1, stdout: "" });
        expect(text.stderr).toContain(url);
        expect(decodeJsonError(json.stdout).error).toMatchObject({
          tag: "Unavailable",
          readOnly: true,
          retryable: true,
        });
      })
  );
});
