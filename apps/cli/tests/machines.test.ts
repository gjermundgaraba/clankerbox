import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, layer } from "@effect/vitest";
import { ScriptFailed } from "@gjermundgaraba/clankerbox-sdk";
import { elapsing } from "@gjermundgaraba/clankerbox-sdk/testing/clock";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  machine,
  snapshot,
} from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import type { StubServer } from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import { DateTime, Deferred, Effect, Schema } from "effect";
import { afterEach, expect } from "vite-plus/test";

import {
  cleanup,
  cli,
  decodeJson,
  decodeJsonError,
  serverIn,
  sizes,
  create,
  writeConfig,
} from "./support.ts";

const stubs: StubServer[] = [];

const server = serverIn(stubs);

const Listed = Schema.Struct({
  machines: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const listedIds = (text: string) =>
  Effect.map(decodeJson(Listed, text), ({ machines }) =>
    machines.map(({ id }) => id)
  );

describe("machines", () => {
  afterEach(async () => {
    await cleanup(stubs);
  });

  layer(NodeServices.layer)((it) => {
    it.effect("machines shows each machine's age", () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const config = yield* writeConfig(dir);

        const createdAt = DateTime.subtract(yield* DateTime.now, {
          days: 3,
          hours: 2,
        });

        const { code, stdout, stderr } = yield* cli(
          ["machines", "--config", config],
          { server: server({ machines: [machine("dev", { createdAt })] }) }
        );

        const row = stdout.split("\n").find((line) => line.startsWith("dev"));

        expect(code).toBe(0);
        expect(stdout.split("\n")[0]).toContain("AGE");
        expect(row?.split(/\s+/u)).toContain("3d");
        expect(stderr).toBe("");
      })
    );

    const held = machine("dev");

    const failing = machine("other", {
      phase: "failed",
      error: new ScriptFailed({
        message: "preparation exited 3",
        script: "preparation",
      }),
    });

    it.effect(
      "machines shows sizes with their units and marks a failed machine",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          const undone = machine("broken", {
            state: "missing",
            phase: "failed",
            error: new ScriptFailed({
              message: "preparation exited 7",
              script: "preparation",
            }),
          });

          const { stdout } = yield* cli(["machines", "--config", config], {
            server: server({ machines: [held, failing, undone] }),
          });

          const rows = stdout.split("\n");

          expect(rows).toHaveLength(4);
          expect(rows[0]?.split(/\s+/u)).toStrictEqual([
            "ID",
            "STATE",
            "PLATFORM",
            "ORIGIN",
            "CPU",
            "RAM",
            "DISK",
            "AGE",
            "HOOKS",
            "STARTUP",
            "ERROR",
          ]);
          expect(rows[1]?.split(/\s+/u).slice(2, 7)).toStrictEqual([
            "linux",
            "snapshot:web",
            "1",
            "1G",
            "10G",
          ]);
          expect(rows[2]).toContain("running (failed)");
          expect(rows[2]).toContain("ScriptFailed");
          expect(rows[3]).toContain("missing, wants running (failed)");
          expect(rows[3]).toContain("ScriptFailed");
        })
    );

    it.effect(
      "get reads one machine a field a line, with what it was asked to be and its last error",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const stub = server({ machines: [held, failing] });

          const fields = (id: string) =>
            Effect.map(
              cli(["get", id, "--config", config], { server: stub }),
              ({ stdout }) =>
                stdout.split("\n").map((line) => line.split(/\s{2,}/u))
            );

          const json = yield* cli(
            ["get", "dev", "--json", "--config", config],
            { server: stub }
          );

          const gone = yield* cli(
            ["get", "gone", "--json", "--config", config],
            { server: stub }
          );

          expect(yield* fields("dev")).toStrictEqual(
            expect.arrayContaining([
              ["ID", "dev"],
              ["STATE", "running"],
              ["RAM", "1G"],
              ["DISK", "10G"],
              ["DESIRED", "running"],
              ["PHASE", "settled"],
              ["ERROR", "-"],
            ])
          );
          expect(yield* fields("other")).toStrictEqual(
            expect.arrayContaining([
              ["STATE", "running (failed)"],
              ["PHASE", "failed"],
              ["ERROR", "ScriptFailed: preparation exited 3"],
            ])
          );
          expect(JSON.parse(json.stdout)).toMatchObject({ id: "dev" });
          expect([
            gone.code,
            decodeJsonError(gone.stdout).error.tag,
          ]).toStrictEqual([1, "NotFound"]);
        })
    );

    it.effect("machines --json carries the machines, and nothing else", () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const config = yield* writeConfig(dir);

        const { code, stdout } = yield* cli(
          ["machines", "--json", "--config", config],
          { server: server({ machines: [machine("dev")] }) }
        );

        expect(code).toBe(0);
        expect(JSON.parse(stdout)).toStrictEqual({
          machines: [
            expect.objectContaining({
              id: "dev",
              createdAt: "2026-10-01T00:00:00.000Z",
            }),
          ],
        });
      })
    );

    it.effect(
      "create uses the named snapshot and exact sizes, and prints the server's ID",
      () =>
        Effect.gen(function* () {
          const config = yield* writeConfig(yield* scratch);
          const stub = server({ snapshots: [snapshot("web")] });

          const made = yield* cli([...create, "--config", config], {
            server: stub,
          });

          expect(made).toMatchObject({ code: 0, stdout: "m-1" });
          expect(stub.creates).toStrictEqual([
            { snapshot: "web", cpu: 3, memoryMiB: 6144, diskGiB: 90 },
          ]);
        })
    );

    it.effect(
      "invalid JSON-mode arguments fail before sending without exposing their values",
      () =>
        Effect.gen(function* () {
          const config = yield* writeConfig(yield* scratch);
          const stub = server({ snapshots: [snapshot("web")] });

          for (const args of [
            ["create", "--snapshot", "web@1", ...sizes],
            ["create", "--snapshot", "web", "--cpu", "two", ...sizes.slice(2)],
            ["start", "dev", "--request-id", "bad.id"],
            ["operation", "lookup", "bad.id"],
            ["forward", "bad.id", "80"],
            ["publish", "dev", "22"],
            ["publish", "dev", "22", "--tcp", "--http"],
            ["publish", "dev", "0", "--http"],
            ["publish", "dev", "65536", "--tcp"],
            ["unpublish", "dev"],
            ["stop", "dev", "--no-force=private-marker"],
            [...create, "--host", "linux"],
            [...create, "box"],
            ["create", "--snapshot", "web"],
            [...create, "--force"],
            ["start", "dev", "--force"],
            ["retry", "dev", "--force"],
          ]) {
            const result = yield* cli([...args, "--config", config, "--json"], {
              server: stub,
            });

            expect(result.code, args.join(" ")).toBe(1);
            expect(result.stdout + result.stderr).not.toContain(
              "private-marker"
            );
            expect(decodeJsonError(result.stdout).error).toMatchObject({
              tag: "Invalid",
              retryable: false,
            });
          }

          for (const args of [["--json=false"], ["--", "printf", "--json"]]) {
            const text = yield* cli(["exec", "dev", "--bad", ...args]);
            expect(text.code).toBe(1);
            expect(text.stderr).toContain("--bad");
          }

          expect(stub.calls).toStrictEqual([]);
        })
    );

    it.effect(
      "a first build is followable but cannot serve a create before publication",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const file = path.join(dir, "web.yaml");
          const stub = server();

          const run = (...args: string[]) =>
            cli([...args, "--config", config], { server: stub });

          yield* write(
            file,
            "source: {type: base, name: ubuntu, platform: linux}\ncpu: 2\nmemoryMiB: 4096\ndiskGiB: 80\n"
          );

          const accepted = yield* run("snapshot", "build", file, "--no-wait");
          const first = yield* run("snapshot", "get", "web", "--json");
          const result = yield* run(...create, "--json");

          const followed = yield* run(
            "operation",
            "follow",
            accepted.stdout,
            "--json"
          );

          expect(accepted.code).toBe(0);
          expect(JSON.parse(first.stdout)).toStrictEqual({
            name: "web",
            building: accepted.stdout,
          });
          expect(JSON.parse(followed.stdout)).toMatchObject({
            id: accepted.stdout,
            status: "published",
          });
          expect(result.code).toBe(1);
          expect(decodeJsonError(result.stdout).error).toMatchObject({
            tag: "NotBuilt",
            snapshot: "web",
            retryable: false,
          });
        })
    );

    it.effect(
      "delete warns about --force on stderr even when the machine is already gone",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          const stub = server();

          const help = yield* cli(["delete", "--help"]);
          expect(help.stdout).toContain("--force");
          expect(help.stdout).toContain("destroys the working disk");

          const text = yield* cli(["delete", "gone", "--config", config], {
            server: stub,
          });

          const json = yield* cli(
            ["delete", "gone", "--force", "--json", "--config", config],
            { server: stub }
          );

          expect(text).toMatchObject({ code: 0, stdout: "" });
          expect(text.stderr).toContain("already gone");
          expect(json.stderr).toContain("destroys the working disk");
          expect(json).toMatchObject({
            code: 0,
            stdout: JSON.stringify({ deleted: "gone" }),
          });
        })
    );

    it.effect(
      "start and stop each wait for the machine to rest, and print where it came to",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const stub = server({ machines: [machine("dev")] });

          const runs = [
            yield* cli(["start", "dev", "--config", config], { server: stub }),
            yield* cli(["stop", "dev", "--config", config], { server: stub }),
          ];

          expect(runs.map(({ code }) => code)).toStrictEqual([0, 0]);
          expect(runs.map(({ stdout }) => stdout)).toStrictEqual([
            "dev running",
            "dev stopped",
          ]);
        })
    );

    it.effect("resize prints the sizes the machine then has", () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const config = yield* writeConfig(dir);

        const stub = server({ machines: [machine("dev")] });

        const { code, stdout, stderr } = yield* cli(
          ["resize", "dev", ...sizes, "--config", config],
          { server: stub }
        );

        expect(stderr).toContain("clankerbox: request ");
        expect(code).toBe(0);
        expect(stdout).toBe("dev: 3 vCPUs, 6G RAM, 90G disk");
      })
    );

    it.effect(
      "a missing local variable fails before a session without printing values",
      () =>
        Effect.gen(function* () {
          for (const command of [["exec"], ["terminal", "run"]]) {
            const result = yield* cli([
              ...command,
              "dev",
              "--env",
              "TOKEN=secret",
              "--env",
              "MISSING",
              "--",
              "true",
            ]);

            expect(result.code).toBe(1);
            expect(result.stderr).toContain("--env");
            expect(result.stderr).not.toContain("secret");
          }
        })
    );

    it.effect(
      "a timed exec exits even if its final JSON error cannot drain",
      () =>
        Effect.gen(function* () {
          const blocked = yield* Deferred.make<undefined>();

          const run = cli(
            [
              "exec",
              "dev",
              "--timeout",
              "1s",
              "--json",
              "--env",
              "MISSING",
              "--",
              "true",
            ],
            {
              write: () =>
                Effect.andThen(
                  Deferred.succeed(blocked, undefined),
                  Effect.never
                ),
            }
          );

          expect(
            (yield* elapsing("31 seconds", run, Deferred.await(blocked))).code
          ).toBe(1);
        })
    );

    it.effect(
      "create --label sends the labels, get shows them, and machines --label lists what carries them",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          const stub = server({
            snapshots: [snapshot("web")],
            machines: [machine("other", { labels: { app: "api" } })],
          });

          const created = yield* cli(
            [
              ...create,
              "--label",
              "app=web",
              "--label",
              "env=ci",
              "--config",
              config,
            ],
            { server: stub }
          );

          const got = yield* cli(["get", "m-1", "--config", config], {
            server: stub,
          });

          const web = yield* cli(
            ["machines", "--label", "app=web", "--json", "--config", config],
            { server: stub }
          );

          const none = yield* cli(
            [
              "machines",
              "--label",
              "app=web",
              "--label",
              "env=qa",
              "--config",
              config,
            ],
            { server: stub }
          );

          const all = yield* cli(["machines", "--json", "--config", config], {
            server: stub,
          });

          expect(created).toMatchObject({ code: 0, stdout: "m-1" });
          expect(stub.creates.map(({ labels }) => labels)).toStrictEqual([
            { app: "web", env: "ci" },
          ]);
          expect(
            got.stdout.split("\n").map((line) => line.split(/\s{2,}/u))
          ).toStrictEqual(
            expect.arrayContaining([["LABELS", "app=web env=ci"]])
          );
          expect(yield* listedIds(web.stdout)).toStrictEqual(["m-1"]);
          expect(none.stderr).toBe("clankerbox: no machines to list");
          expect(yield* listedIds(all.stdout)).toStrictEqual(["other", "m-1"]);
        })
    );
  });
});
