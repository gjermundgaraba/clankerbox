import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, layer } from "@effect/vitest";
import {
  Capacity,
  ScriptFailed,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { ticking } from "@gjermundgaraba/clankerbox-sdk/testing/clock";
import {
  scratch,
  write,
  writeBytes,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  machine,
  snapshot,
} from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import type { StubServer } from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import { Effect } from "effect";
import { afterEach, expect } from "vite-plus/test";

import {
  cleanup,
  cli,
  decodeJsonError,
  serverIn,
  serverUrl,
  sizes,
  create,
  writeConfig,
} from "./support.ts";

const stubs: StubServer[] = [];

const server = serverIn(stubs);

describe("commands", () => {
  afterEach(async () => {
    await cleanup(stubs);
  });

  layer(NodeServices.layer)((it) => {
    it.effect(
      "invalid hook files identify the file without printing rejected values",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const file = path.join(dir, "api.yaml");

          for (const yaml of [
            "strat: rejected-marker",
            "start: {argv: [ok], timeoutSeconds: 1, env: rejected-marker}",
            "start: *rejected-marker",
            "start: {argv: [rejected-marker-\u00FF], timeoutSeconds: 1}",
          ]) {
            yield* writeBytes(file, Buffer.from(yaml, "latin1"));

            const result = yield* cli([
              "hooks",
              "save",
              file,
              "--config",
              config,
              "--json",
            ]);

            expect(result.code).toBe(1);
            expect(result.stdout + result.stderr).not.toContain(
              "rejected-marker"
            );
            expect(decodeJsonError(result.stdout).error).toMatchObject({
              tag: "Invalid",
              file,
            });
          }
        })
    );

    it.effect(
      "build and machine --env send only named local variables, never inline values",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const file = path.join(dir, "web.yaml");
          yield* write(
            file,
            "source: {type: base, platform: linux, name: ubuntu}\ncpu: 2\nmemoryMiB: 2048\ndiskGiB: 10\n"
          );

          const stub = server({
            machines: [machine("dev")],
            snapshots: [snapshot("web")],
          });

          const sent: unknown[] = [];

          const endpoint: StubServer = {
            ...stub,
            handler: async (request, context) => {
              sent.push(await request.clone().json());

              return await stub.handler(request, context);
            },
          };

          const selected = { TOKEN: "private-marker=1", EMPTY: "" };

          const run = (...args: string[]) =>
            cli([...args, "--config", config, "--json", "--no-wait"], {
              server: endpoint,
              env: { ...selected, OTHER: "unselected" },
            });

          for (const command of [
            ["snapshot", "build", file],
            create,
            ["start", "dev"],
            ["retry", "dev"],
            ["resize", "dev", ...sizes],
            ["stop", "dev"],
            ["delete", "dev"],
          ]) {
            for (const name of ["TOKEN=private-marker", "MISSING"]) {
              const invalid = yield* run(...command, "--env", name);
              expect(decodeJsonError(invalid.stdout).error.tag).toBe("Invalid");
              expect(invalid.stdout + invalid.stderr).not.toContain(
                "private-marker"
              );
            }

            const accepted = yield* run(
              ...command,
              "--env",
              "TOKEN",
              "--env",
              "EMPTY"
            );

            expect(accepted.code, accepted.stderr).toBe(0);
            expect(accepted.stdout + accepted.stderr).not.toContain(
              "private-marker"
            );
            expect(sent.splice(0)).toStrictEqual([
              expect.objectContaining({ env: selected }),
            ]);
          }
        })
    );

    it.effect(
      "a read exits 1 when the control plane doesn't answer, saying which one and printing no list",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          for (const command of [["machines"], ["hosts"], ["capacity"]]) {
            const { code, stdout, stderr } = yield* cli(
              [...command, "--config", config],
              { server: "down" }
            );

            const json = yield* cli(
              [...command, "--json", "--config", config],
              {
                server: "down",
              }
            );

            expect(code, command.join(" ")).toBe(1);
            expect(stdout).toBe("");
            expect(stderr).not.toContain("clankerbox: no ");
            expect(stderr).toContain(serverUrl);
            expect(json.code, command.join(" ")).toBe(1);
            expect(decodeJsonError(json.stdout).error).toMatchObject({
              tag: "Unavailable",
              readOnly: true,
              retryable: true,
            });
          }
        })
    );

    it.effect(
      "a retryable error says so in --json, with where it was met",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          const stub = server({ snapshots: [snapshot("web")] });

          stub.script("m-1", [
            {
              phase: "failed",
              state: "missing",
              error: new Capacity({ message: "RAM budget is full" }),
            },
          ]);

          const { code, stdout } = yield* cli(
            [...create, "--json", "--config", config],
            { server: stub }
          );

          expect(code).toBe(1);
          expect(decodeJsonError(stdout).error).toMatchObject({
            message: "RAM budget is full",
            operationId: "command-1",
            tag: "Capacity",
            retryable: true,
            action: "createMachine",
            id: "m-1",
            made: "m-1",
          });
        })
    );

    it.effect(
      "a machine that rests failed fails the command that waited on it, with the row's error and what it made",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const stub = server({ snapshots: [snapshot("web")] });

          stub.script("m-1", [
            {
              phase: "failed",
              state: "missing",
              error: new ScriptFailed({
                message: "preparation exited 7",
                script: "preparation",
              }),
            },
          ]);

          const { code, stdout } = yield* cli(
            [...create, "--json", "--config", config],
            { server: stub }
          );

          expect(code).toBe(1);
          expect(decodeJsonError(stdout).error).toMatchObject({
            tag: "ScriptFailed",
            message: "preparation exited 7",
            action: "createMachine",
            id: "m-1",
            made: "m-1",
          });
        })
    );

    it.effect(
      "resize distinguishes refusal from a failure after acceptance even with the same error",
      () =>
        Effect.gen(function* () {
          const config = yield* writeConfig(yield* scratch);
          const args = ["resize", "dev", ...sizes, "--config", config];
          const error = new Unsizable({ message: "disk cannot shrink" });

          const refused = yield* cli(args, {
            server: server({ refuse: { resizeMachine: error } }),
          });

          const stub = server({ machines: [machine("dev")] });
          stub.script("dev", [{ phase: "failed", error }]);
          const failed = yield* cli(args, { server: stub });

          expect(refused.stderr).toContain("resize dev refused");
          expect(failed.stderr).toContain("resize dev accepted");
          expect(failed.stderr).toContain("operation command-1 failed");
        })
    );

    it.effect(
      "a machine whose host stays unreachable ends the command as a long outage does, saying the request is saved",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          const stub = server({
            machines: [machine("dev", { state: "unknown" })],
          });

          stub.script("dev", ["waiting"]);

          const { code, stdout } = yield* ticking(
            cli(["start", "dev", "--json", "--config", config], {
              server: stub,
            })
          );

          const { error } = decodeJsonError(stdout);

          expect(code).toBe(1);
          expect(error).toMatchObject({
            tag: "Unavailable",
            readOnly: false,
            retryable: false,
          });
          expect(error.message).toContain("the request is saved");
        })
    );

    it.effect(
      "a mutation whose reply is lost says the action may have run, without a made-up ID",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const stub = server({ snapshots: [snapshot("web")] });

          const { code, stderr } = yield* cli(
            [...create, "--request-id", "build-dev", "--config", config],
            { server: { lost: stub } }
          );

          expect(code).toBe(1);
          expect(stderr).toContain("may have run");
          expect(stderr).toContain("look up request build-dev");
          expect(stub.held()).toStrictEqual(["m-1"]);
        })
    );

    it.effect(
      "--no-wait answers once the request is recorded, and reads nothing after",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const stub = server({ snapshots: [snapshot("web")] });

          const made = yield* cli(
            [...create, "--no-wait", "--json", "--config", config],
            { server: stub }
          );

          const removed = yield* cli(
            ["delete", "m-1", "--no-wait", "--config", config],
            { server: stub }
          );

          expect(made.code).toBe(0);
          expect(JSON.parse(made.stdout)).toMatchObject({
            id: "command-1",
            machine: { id: "m-1", phase: "observing" },
          });
          expect(removed).toMatchObject({ code: 0, stdout: "command-2" });
          expect(stub.calls).toStrictEqual([
            "machine.create",
            "machine.delete",
          ]);
        })
    );

    it.effect(
      "a list with nothing in it prints no table and says so on stderr",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);
          const stub = server();

          const machines = yield* cli(["machines", "--config", config], {
            server: stub,
          });

          const json = yield* cli(["machines", "--json", "--config", config], {
            server: stub,
          });

          const snapshots = yield* cli(
            ["snapshot", "list", "--config", config],
            {
              server: stub,
            }
          );

          expect(machines).toMatchObject({
            code: 0,
            stdout: "",
            stderr: "clankerbox: no machines to list",
          });
          expect(JSON.parse(json.stdout)).toStrictEqual({ machines: [] });
          expect(snapshots).toMatchObject({
            code: 0,
            stdout: "",
            stderr: "clankerbox: no snapshots to list",
          });
        })
    );

    it.effect(
      "a server URL with a trailing slash still reaches its routes",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = path.join(dir, "config.json");

          yield* writeConfig(dir, `${serverUrl}/`);

          const { code, stdout } = yield* cli(["hosts", "--config", config], {
            server: server(),
          });

          expect(code).toBe(0);
          expect(stdout).toContain("ubuntu");
        })
    );
  });

  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "--timeout stops the wait, says the request is saved, and exits 1",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const config = yield* writeConfig(dir);

          const waiting = (...args: string[]) => {
            const stub = server({ snapshots: [snapshot("web")] });
            stub.script("m-1", ["creating"]);

            return cli(
              [...create, "--timeout", "1s", "--config", config, ...args],
              { server: stub }
            );
          };

          const [text, json] = yield* Effect.all(
            [waiting(), waiting("--json")],
            { concurrency: "unbounded" }
          );

          expect(text.code).toBe(1);
          expect(text.stderr).toContain("accepted");
          expect(text.stderr).toContain("follow operation command-1");
          expect(json.code).toBe(1);
          expect(decodeJsonError(json.stdout).error).toMatchObject({
            tag: "Unavailable",
            retryable: false,
            readOnly: false,
            operationId: "command-1",
            id: "m-1",
            made: "m-1",
          });
        })
    );
  });
});
