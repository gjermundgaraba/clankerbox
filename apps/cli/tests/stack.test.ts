import { existsSync, rmSync } from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { read, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { hostKeySetup } from "@gjermundgaraba/clankerbox-server/testing";
import { Effect, Fiber, Schedule, Schema, Stdio, Stream } from "effect";
import { expect, vi } from "vite-plus/test";

import { capture, cli, setUp, sizes, decodeJsonError } from "./support.ts";

vi.setConfig({ testTimeout: 30_000 });

const twoHosts = { hosts: [{ id: "alpha" }, { id: "beta" }] };

const setupScript = `#!/bin/sh
set -eu
${hostKeySetup}echo set-up >"$CLANKERBOX_ROOT/setup-ran"
`;

const setupRuns = (dir: string) =>
  Effect.map(
    read(path.join(dir, "setup-runs")),
    (text) => text.trim().split("\n").length
  );

const countedTemplate = (dir: string) =>
  Effect.gen(function* () {
    const file = path.join(dir, "web.yaml");

    yield* write(
      path.join(dir, "web-setup.sh"),
      `#!/bin/sh
set -eu
${hostKeySetup}echo ran >>"${path.join(dir, "setup-runs")}"
`
    );
    yield* write(
      file,
      "base: ubuntu\nruntime: smolvm\nsize: small\nsetup: web-setup.sh\n"
    );

    return file;
  });

const decodeJson = <S extends Schema.Top>(schema: S, text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text, {
    onExcessProperty: "ignore",
  });

const MachineJson = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  phase: Schema.String,
  cpu: Schema.Int,
  ramMib: Schema.Int,
  diskGib: Schema.Int,
  hostKey: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Struct({ _tag: Schema.String })),
});

const CapacityJson = Schema.Struct({
  usage: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      resource: Schema.String,
      used: Schema.optionalKey(Schema.Int),
      limit: Schema.optionalKey(Schema.Int),
    })
  ),
  unreported: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      state: Schema.String,
      problem: Schema.String,
    })
  ),
});

const used = (text: string) =>
  Effect.map(decodeJson(CapacityJson, text), ({ usage }) =>
    usage.map(({ resource, used: amount }) => [resource, amount])
  );

const fieldsOf = (text: string) =>
  text.split("\n").map((line) => line.split(/\s{2,}/u));

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "create, stop, start and delete reach the VM, and the CLI prints each outcome",
    () =>
      Effect.gen(function* () {
        const { hosts, run } = yield* setUp();

        const created = yield* run(["create", "dev", ...sizes]);
        const stopped = yield* run(["stop", "dev"]);
        const started = yield* run(["start", "dev"]);
        const listed = yield* run(["machines"]);
        const got = yield* run(["get", "dev"]);
        const removed = yield* run(["delete", "dev"]);
        const again = yield* run(["delete", "dev"]);
        const after = yield* run(["machines"]);

        expect(created).toMatchObject({ code: 0, stdout: "dev" });
        expect(stopped).toMatchObject({ code: 0, stdout: "dev stopped" });
        expect(started).toMatchObject({ code: 0, stdout: "dev running" });
        expect(listed.stdout).toMatch(
          /^dev\s+running\s+ubuntu\s+-\s+small\s+2\s+4G\s+\d+G\s+\d+s/mu
        );
        expect(
          JSON.parse((yield* run(["delete", "dev", "--json"])).stdout)
        ).toStrictEqual({ deleted: "dev" });
        expect(fieldsOf(got.stdout)).toStrictEqual(
          expect.arrayContaining([
            ["ID", "dev"],
            ["STATE", "running"],
            ["DESIRED", "running"],
            ["PHASE", "settled"],
          ])
        );
        expect(removed).toMatchObject({ code: 0, stdout: "dev" });
        expect(again.stderr).toContain("already gone");
        expect(after).toMatchObject({
          code: 0,
          stdout: "",
          stderr: "clankerbox: no machines to list",
        });
        expect(hosts[0]?.fake.machines.size).toBe(0);
      })
  );

  it.effect(
    "a client that knows one URL sees bare names, and no host in anything it prints of a machine",
    () =>
      Effect.gen(function* () {
        const { run } = yield* setUp(twoHosts);

        const created = yield* run(["create", "dev", ...sizes]);
        const json = yield* run(["get", "dev", "--json"]);

        const outputs = [
          created.stdout,
          json.stdout,
          (yield* run(["get", "dev"])).stdout,
          (yield* run(["machines"])).stdout,
          (yield* run(["machines", "--json"])).stdout,
          (yield* run(["stop", "dev", "--json"])).stdout,
          (yield* run(["start", "dev"])).stdout,
        ];

        expect(created).toMatchObject({ code: 0, stdout: "dev" });
        expect((yield* decodeJson(MachineJson, json.stdout)).id).toBe("dev");
        expect(JSON.parse(json.stdout)).not.toHaveProperty("host");

        for (const output of outputs) {
          expect(output).not.toMatch(/alpha|beta|\w+_dev/u);
        }
      })
  );

  it.effect(
    "a create on a full host lands on the next one, and the client sees no difference",
    () =>
      Effect.gen(function* () {
        const { run } = yield* setUp({
          ...twoHosts,
          runtime: { runtime: { ramBudgetMib: 8192 } },
        });

        const big = yield* run([
          "create",
          "big",
          ...sizes.slice(0, 4),
          "--size",
          "medium",
        ]);

        const small = yield* run(["create", "small", ...sizes]);
        const json = yield* run(["get", "small", "--json"]);
        const listed = yield* run(["machines"]);
        const capacity = yield* run(["capacity", "--json"]);

        expect(big).toMatchObject({ code: 0, stdout: "big", stderr: "" });
        expect(small).toMatchObject({ code: 0, stdout: "small", stderr: "" });
        expect(yield* decodeJson(MachineJson, json.stdout)).toMatchObject({
          id: "small",
          state: "running",
          phase: "settled",
        });
        expect(json.stdout).not.toMatch(/alpha|beta/u);
        expect(listed.stdout).not.toMatch(/alpha|beta|failed/u);
        expect(
          (yield* decodeJson(CapacityJson, capacity.stdout)).usage.filter(
            ({ resource }) => resource === "ramMib"
          )
        ).toStrictEqual([
          { host: "alpha", resource: "ramMib", used: 8192, limit: 8192 },
          { host: "beta", resource: "ramMib", used: 4096, limit: 8192 },
        ]);
      })
  );

  it.effect(
    "hosts and capacity answer for an operator, and say which host is unreachable",
    () =>
      Effect.gen(function* () {
        const { hosts, run } = yield* setUp(twoHosts);

        yield* run(["create", "dev", ...sizes]);

        const listed = yield* run(["hosts"]);
        const json = yield* run(["hosts", "--json"]);
        const capacity = yield* run(["capacity"]);
        const dev = hosts[0]?.fake.machines.get("dev");

        if (dev === undefined) {
          return yield* Effect.die("alpha did not create dev");
        }

        dev.state = "unknown";
        const unread = yield* run(["capacity"]);

        yield* hosts[1]?.dispose ?? Effect.void;

        const parted = yield* run(["hosts", "--json"]);
        const partedText = yield* run(["hosts"]);
        const short = yield* run(["capacity", "--json"]);
        const shortText = yield* run(["capacity"]);

        expect(listed.code).toBe(0);
        expect(listed.stdout).toMatch(/^alpha\s+up\s+smolvm\s/mu);
        expect(listed.stdout).toMatch(/^beta\s+up\s+smolvm\s/mu);
        expect(listed.stdout).toContain("ubuntu");
        expect(JSON.parse(json.stdout)).toMatchObject({
          hosts: [
            {
              id: "alpha",
              state: "up",
              runtime: "smolvm",
              runtimeVersion: "fake",
              bases: ["ubuntu"],
              sizes: ["small", "medium", "large", "xlarge"],
            },
            {
              id: "beta",
              state: "up",
              runtime: "smolvm",
              runtimeVersion: "fake",
              bases: ["ubuntu"],
              sizes: ["small", "medium", "large", "xlarge"],
            },
          ],
        });
        expect(capacity.code).toBe(0);
        expect(capacity.stdout).toMatch(/^alpha\s+ram\s+4G\s+-$/mu);
        expect(unread.stdout).toMatch(/^alpha\s+ram\s+\?\s+-$/mu);
        expect(unread.stderr).toBe(
          "clankerbox: alpha couldn't read the state of dev, so it shows ? for what they use"
        );
        expect(JSON.parse(parted.stdout)).toMatchObject({
          hosts: [
            { id: "alpha", state: "up" },
            { id: "beta", state: "unreachable" },
          ],
        });
        expect(partedText.stdout).toMatch(/^beta\s+unreachable\s+-\s/mu);
        expect(
          (yield* decodeJson(CapacityJson, short.stdout)).unreported.map(
            ({ host, state }) => [host, state]
          )
        ).toStrictEqual([["beta", "unreachable"]]);
        expect(shortText.stderr).toContain(
          "host beta didn't report its capacity"
        );
      })
  );

  it.effect(
    "a create with --host lands on that host alone, reads its runtime, and --host of a host the control plane doesn't know answers NotOffered",
    () =>
      Effect.gen(function* () {
        const { run } = yield* setUp(twoHosts);

        const pin = yield* run(["create", "pin", ...sizes, "--host", "beta"]);

        const lost = yield* run([
          "create",
          "lost",
          ...sizes,
          "--host",
          "nope",
          "--json",
        ]);

        const json = yield* run(["get", "pin", "--json"]);
        const table = yield* run(["get", "pin"]);
        const capacity = yield* run(["capacity", "--json"]);

        expect(pin).toMatchObject({ code: 0, stdout: "pin" });
        expect(lost.code).toBe(1);
        expect(decodeJsonError(lost.stdout).error).toMatchObject({
          tag: "NotOffered",
          retryable: false,
        });
        expect(JSON.parse(json.stdout)).toMatchObject({ runtime: "smolvm" });
        expect(JSON.parse(json.stdout)).not.toHaveProperty("kind");
        expect(table.stdout).toMatch(/^RUNTIME\s+smolvm$/mu);
        expect(
          (yield* decodeJson(CapacityJson, capacity.stdout)).usage.filter(
            ({ resource }) => resource === "ramMib"
          )
        ).toStrictEqual([
          { host: "alpha", resource: "ramMib", used: 0 },
          { host: "beta", resource: "ramMib", used: 4096 },
        ]);
      })
  );

  it.effect(
    "a failed create shows its error in JSON and in the list of machines",
    () =>
      Effect.gen(function* () {
        const { hosts, run } = yield* setUp();

        hosts[0]?.fake.failNext(
          "create",
          new Internal({ message: "krun EINVAL" })
        );

        const created = yield* run(["create", "dev", ...sizes, "--json"]);

        const held = yield* run(["get", "dev", "--json"]);
        const listed = yield* run(["machines"]);

        const { error } = decodeJsonError(created.stdout);

        expect(created.code).toBe(1);
        expect(error.tag).toBe("Internal");
        expect(error.message).toContain("krun EINVAL");
        expect(yield* decodeJson(MachineJson, held.stdout)).toMatchObject({
          id: "dev",
          state: "missing",
          phase: "failed",
          error: { _tag: "Internal" },
        });
        expect(listed.stdout).toContain("Internal");

        expect(listed.stdout).toContain("missing, wants running (failed)");
      })
  );

  it.effect(
    "a clone of a build whose setup succeeded holds what the setup did, records the host key, and ssh-known-hosts prints it for a .cbx name",
    () =>
      Effect.gen(function* () {
        const { dir, hosts, run } = yield* setUp();
        const script = path.join(dir, "setup.sh");

        const file = path.join(dir, "web.yaml");

        yield* write(script, setupScript);
        yield* write(
          file,
          "base: ubuntu\nruntime: smolvm\nsize: small\nsetup: setup.sh\n"
        );
        yield* run(["template", "build", file]);

        const created = yield* run(["create", "dev", "--template", "web"]);

        const machine = yield* decodeJson(
          MachineJson,
          (yield* run(["get", "dev", "--json"])).stdout
        );

        const details = yield* run(["get", "dev"]);
        expect(fieldsOf(details.stdout)).toContainEqual([
          "HOST_KEY",
          machine.hostKey,
        ]);
        expect(details.stdout).toMatch(/^SSH\s+admin@127\.0\.0\.1:\d+$/mu);
        const known = yield* run(["ssh-known-hosts", "dev.cbx", "dev.cbx"]);

        const ran = yield* read(
          path.join(hosts[0]?.fake.root("dev") ?? "", "setup-ran")
        );

        expect(created).toMatchObject({ code: 0, stdout: "dev" });
        expect(machine.hostKey).toMatch(/^ssh-ed25519 /u);
        expect(known).toMatchObject({
          code: 0,
          stdout: `dev.cbx ${machine.hostKey}`,
        });
        expect(ran).toBe("set-up\n");
      })
  );

  it.effect(
    "a create from a template, also at larger sizes, runs no setup",
    () =>
      Effect.gen(function* () {
        const { dir, run } = yield* setUp();
        const file = yield* countedTemplate(dir);
        const built = yield* run(["template", "build", file]);

        const fast = yield* run(["create", "fast", "--template", "web"]);

        const large = yield* run([
          "create",
          "large",
          "--template",
          "web@1",
          "--size",
          "medium",
        ]);

        const got = yield* decodeJson(
          Schema.Struct({ template: Schema.String, ramMib: Schema.Int }),
          (yield* run(["get", "large", "--json"])).stdout
        );

        expect(built).toMatchObject({ code: 0, stdout: "web@1" });
        expect([fast.code, fast.stdout]).toStrictEqual([0, "fast"]);
        expect([large.code, large.stdout]).toStrictEqual([0, "large"]);
        expect(got).toStrictEqual({ template: "web@1", ramMib: 8192 });
        expect(yield* setupRuns(dir)).toBe(1);
      })
  );

  it.effect(
    "resize grows a running machine by a restart and a stopped one in place, refuses a smaller class, and capacity counts only running machines",
    () =>
      Effect.gen(function* () {
        const { run } = yield* setUp();

        yield* run(["create", "dev", ...sizes]);

        const hot = yield* run(["resize", "dev", "--size", "medium"]);

        const held = yield* run(["capacity", "--json"]);

        yield* run(["stop", "dev"]);

        const cold = yield* run(["resize", "dev", "--size", "large"]);
        const idle = yield* run(["capacity", "--json"]);

        const smaller = yield* run([
          "resize",
          "dev",
          "--size",
          "medium",
          "--json",
        ]);

        expect(hot).toMatchObject({
          code: 0,
          stdout: "dev medium: 4 vCPUs, 8G RAM, 80G disk",
        });
        expect(yield* used(held.stdout)).toStrictEqual([
          ["cpu", 4],
          ["ramMib", 8192],
        ]);
        expect(cold).toMatchObject({
          code: 0,
          stdout: "dev large: 8 vCPUs, 16G RAM, 149G disk",
        });
        expect(yield* used(idle.stdout)).toStrictEqual([
          ["cpu", 0],
          ["ramMib", 0],
        ]);
        expect(decodeJsonError(smaller.stdout).error.tag).toBe("Unsizable");
      })
  );

  it.effect(
    "with every host full a create fails as a retryable Capacity, its row says so, and capacity shows the limit",
    () =>
      Effect.gen(function* () {
        const { run } = yield* setUp({
          runtime: { runtime: { ramBudgetMib: 8192 } },
        });

        const first = yield* run([
          "create",
          "big",
          ...sizes.slice(0, 4),
          "--size",
          "medium",
        ]);

        const second = yield* run(["create", "small", ...sizes, "--json"]);
        const held = yield* run(["get", "small", "--json"]);
        const capacity = yield* run(["capacity", "--json"]);

        expect(first).toMatchObject({ code: 0, stdout: "big" });
        expect(decodeJsonError(second.stdout).error).toMatchObject({
          tag: "Capacity",
          action: "createMachine",
          id: "small",
          made: "small",
          retryable: true,
        });
        expect(yield* decodeJson(MachineJson, held.stdout)).toMatchObject({
          state: "missing",
          phase: "failed",
          error: { _tag: "Capacity" },
        });
        expect(
          (yield* decodeJson(CapacityJson, capacity.stdout)).usage
        ).toContainEqual({
          host: "smolvm",
          resource: "ramMib",
          used: 8192,
          limit: 8192,
        });
      })
  );

  it.effect(
    "exec runs in the VM as the user named with its env and stdin, exits with the command's code, and is WrongState on a stopped machine",
    () =>
      Effect.gen(function* () {
        const { config, run } = yield* setUp();

        yield* run(["create", "dev", ...sizes]);

        const input = `${String.fromCodePoint(0xfe_ff)}å\n€`;
        const bytes = new TextEncoder().encode(input);

        const stdio = Stdio.layerTest({
          stdin: Stream.make(bytes.slice(0, 4), bytes.slice(4)),
        });

        const exec = (args: readonly string[]) =>
          cli(["exec", "dev", "--json", "--config", config, ...args], {
            stdio,
            env: { TOKEN: "t=1 secret", EMPTY: "" },
          });

        yield* exec(["--", "useradd", "user"]);

        const ran = yield* exec([
          "--user",
          "user",
          "--env",
          "TOKEN",
          "--env",
          "EMPTY",
          "--env",
          "MODE=fast",
          "--stdin",
          "--",
          "/bin/sh",
          "-c",
          'printf "%s %s %s %s" "$CLANKERBOX_USER" "$TOKEN" "$MODE${EMPTY-unset}" "$(cat)"; exit 3',
        ]);

        yield* run(["stop", "dev"]);

        const stopped = yield* exec(["--", "true"]);

        expect(ran.code).toBe(3);
        expect(JSON.parse(ran.stdout)).toStrictEqual({
          exitCode: 3,
          output: `user t=1 secret fast ${input}`,
          truncated: false,
        });
        expect(stopped.code).toBe(1);
        expect(decodeJsonError(stopped.stdout).error).toMatchObject({
          tag: "WrongState",
          state: "stopped",
        });
      })
  );

  it.effect(
    "exec past its --timeout whose end its host couldn't confirm exits 124 with the output, says on stderr why the command may still run, and --json shows it",
    () =>
      Effect.gen(function* () {
        const { config, hosts, run } = yield* setUp();

        yield* run(["create", "dev", ...sizes]);

        const fake = hosts[0]?.fake;
        const began = path.join(fake?.root("dev") ?? "", "began");

        const unended = (flags: readonly string[]) =>
          Effect.gen(function* () {
            const { stdio, output } = capture();

            rmSync(began, { force: true });

            const ran = yield* Effect.forkChild(
              cli(
                [
                  "exec",
                  "dev",
                  ...flags,
                  "--timeout",
                  "1s",
                  "--config",
                  config,
                  "--",
                  "sh",
                  "-c",
                  'echo owed; : >"$CLANKERBOX_ROOT/began"; sleep 30',
                ],
                { stdio }
              )
            );

            yield* Effect.sync(() => existsSync(began)).pipe(
              Effect.repeat({
                until: (found) => found,
                schedule: Schedule.spaced("20 millis"),
              })
            );
            fake?.failNext(
              "exec",
              new Internal({ message: "the guest went away" })
            );

            return { ...(yield* Fiber.join(ran)), printed: output() };
          });

        const plain = yield* unended([]);
        const json = yield* unended(["--json"]);

        expect([plain.code, plain.printed]).toStrictEqual([124, "owed\n"]);
        expect(plain.stderr).toBe(
          "clankerbox: the command ran past its timeout and may still run in dev: the guest went away"
        );
        expect([json.code, JSON.parse(json.stdout)]).toStrictEqual([
          124,
          {
            exitCode: 124,
            output: "owed\n",
            truncated: false,
            mayStillRun: "the guest went away",
          },
        ]);
      })
  );

  it.effect(
    "with the host down, --no-wait succeeds and --timeout says the request is saved",
    () =>
      Effect.gen(function* () {
        const { hosts, run } = yield* setUp();

        yield* run(["create", "dev", ...sizes]);
        yield* hosts[0]?.dispose ?? Effect.void;

        const pending = yield* run(["stop", "dev", "--no-wait", "--json"]);
        expect(pending.code).toBe(0);
        expect(JSON.parse(pending.stdout)).toMatchObject({
          id: "dev",
          desired: "stopped",
        });

        const stopped = yield* run([
          "stop",
          "dev",
          "--json",
          "--timeout",
          "1s",
        ]);

        const held = yield* run(["get", "dev", "--json"]);
        const { error } = decodeJsonError(stopped.stdout);

        expect(stopped.code).toBe(1);
        expect(error).toMatchObject({
          tag: "Unavailable",
          retryable: false,
          readOnly: false,
        });
        expect(error.message).toContain("the request is saved");
        expect(held.code).toBe(0);
        expect(yield* decodeJson(MachineJson, held.stdout)).toMatchObject({
          id: "dev",
          phase: "waiting",
        });
      })
  );
});
