import { once } from "node:events";
import { connect, createServer } from "node:net";
import path from "node:path";
import { buffer } from "node:stream/consumers";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Capacity, Internal } from "@gjermundgaraba/clankerbox-sdk";
import {
  mkdir,
  read,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { stubServer } from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import { testTls } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  withClient,
  seed,
  web,
} from "@gjermundgaraba/clankerbox-server/testing";
import { Effect, FileSystem, Option, Predicate, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect, vi } from "vite-plus/test";

import { cli, writeConfig, decodeJsonError } from "./support.ts";
import type { CliRun } from "./support.ts";

vi.setConfig({ testTimeout: 30_000 });

const http = NodeHttpClient.layerNodeHttp;

const base =
  "source: {type: base, name: ubuntu, platform: linux}\ncpu: 2\nmemoryMiB: 4096\ndiskGiB: 80\n";

const resources = ["--cpu", "2", "--memory-mib", "4096", "--disk-gib", "80"];
const larger = ["--cpu", "4", "--memory-mib", "8192", "--disk-gib", "80"];
const create = ["create", "--snapshot", "web", ...resources];

const setUp = (options?: Parameters<typeof withClient>[0]) =>
  Effect.gen(function* () {
    const served = yield* Effect.orDie(withClient(options));
    const { dir, url } = served;
    const config = yield* writeConfig(dir, url);

    const run = (
      args: readonly string[],
      env: Readonly<Record<string, string>> = {}
    ) => cli([...args, "--config", config], { http, env });

    const build = seed(served.client);

    const makeMachine = Effect.gen(function* () {
      yield* build;
      const made = yield* run(create);
      expect(made.code, made.stderr).toBe(0);

      return made.stdout;
    });

    return { ...served, run, build, makeMachine };
  });

const machineCli = Effect.gen(function* () {
  const { dir, run, makeMachine, url } = yield* setUp();
  const id = yield* makeMachine;
  const config = path.join(dir, "clankerbox");
  yield* mkdir(config);
  yield* writeConfig(config, url);
  const ca = path.join(dir, "ca.pem");
  yield* write(ca, testTls.cert);

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const input = Buffer.alloc(
    80 * 1024,
    Buffer.from([0xef, 0xbb, 0xbf, 0, 0xff])
  );

  const spawn = (args: readonly string[]) =>
    spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [path.join(import.meta.dirname, "../dist/clankerbox.mjs"), ...args],
        {
          cwd: dir,
          env: {
            HOME: dir,
            XDG_CONFIG_HOME: dir,
            NODE_EXTRA_CA_CERTS: ca,
            TOKEN: "t=1",
            EMPTY: "",
          },
          stdin: args[0] === "exec" ? Stream.succeed(input) : Stream.empty,
        }
      )
    );

  const call = Effect.fnUntraced(function* (args: readonly string[]) {
    const child = yield* spawn(args);

    return yield* Effect.all(
      {
        code: child.exitCode,
        stdout: Stream.runCollect(child.stdout).pipe(
          Effect.map((bytes) => Buffer.concat(bytes))
        ),
        stderr: Stream.mkString(Stream.decodeText(child.stderr)),
      },
      { concurrency: "unbounded" }
    );
  }, Effect.scoped);

  return { run, call, spawn, id, input, dir };
});

const firstLine = (child: ChildProcessSpawner.ChildProcessHandle) =>
  child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runHead,
    Effect.map(Option.getOrThrow)
  );

const twoHosts = { hosts: [{ id: "alpha" }, { id: "beta" }] };

const buildScript = `#!/bin/sh
set -eu
echo set-up >"$CLANKERBOX_ROOT/build-ran"
`;

const buildRuns = (dir: string) =>
  Effect.map(
    read(path.join(dir, "build-runs")),
    (text) => text.trim().split("\n").length
  );

const countedSnapshot = (dir: string) =>
  Effect.gen(function* () {
    const file = path.join(dir, "web.yaml");

    yield* write(
      path.join(dir, "web-build.sh"),
      `#!/bin/sh
set -eu
echo ran >>"${path.join(dir, "build-runs")}"
`
    );
    yield* write(file, `${base}build: {script: web-build.sh}\n`);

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
  memoryMiB: Schema.Int,
  diskGiB: Schema.Int,
  error: Schema.optionalKey(Schema.Struct({ _tag: Schema.String })),
});

const HostsJson = Schema.Struct({
  hosts: Schema.Array(
    Schema.Struct({ id: Schema.String, runtimeVersion: Schema.String })
  ),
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

const madeId = (error: ReturnType<typeof decodeJsonError>["error"]) =>
  Schema.decodeUnknownEffect(Schema.String)(
    "made" in error ? error.made : undefined
  );

const answersOnUndone = (
  id: string,
  run: (args: readonly string[]) => Effect.Effect<CliRun>
) => {
  const outcome = (args: readonly string[]) =>
    Effect.map(run([...args, "--json"]), ({ code, stdout }) =>
      code === 0 ? "answered" : decodeJsonError(stdout).error.tag
    );

  return Effect.all({
    started: outcome(["start", id]),
    removed: outcome(["delete", id]),
    gone: outcome(["get", id]),
  });
};

const fieldsOf = (text: string) =>
  text.split("\n").map((line) => line.split(/\s{2,}/u));

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "create, stop, start and delete reach the VM, and the CLI prints each outcome",
    () =>
      Effect.gen(function* () {
        const { client, hosts, run, makeMachine } = yield* setUp();

        const id = yield* makeMachine;
        yield* client.holdMachine({ id });
        const stopped = yield* run(["stop", id, "--force"]);
        const started = yield* run(["start", id]);
        const listed = yield* run(["machines"]);
        const got = yield* run(["get", id]);

        yield* client.holdMachine({ id });

        const removed = yield* run([
          "delete",
          id,
          "--force",
          "--request-id",
          "retire",
          "--no-wait",
        ]);

        const followed = yield* run([
          "operation",
          "follow",
          removed.stdout,
          "--json",
        ]);

        const receipt = yield* run(["operation", "lookup", "retire", "--json"]);
        const again = yield* run(["delete", id]);
        const after = yield* run(["machines"]);

        expect(stopped).toMatchObject({ code: 0, stdout: `${id} stopped` });
        expect(started).toMatchObject({ code: 0, stdout: `${id} running` });
        expect(listed.stdout).toContain(id);
        expect(fieldsOf(got.stdout)).toStrictEqual(
          expect.arrayContaining([
            ["ID", id],
            ["STATE", "running"],
            ["DESIRED", "running"],
            ["PHASE", "settled"],
          ])
        );
        expect(removed.code).toBe(0);
        expect(JSON.parse(followed.stdout)).toMatchObject({
          id: removed.stdout,
          status: "succeeded",
          command: "delete",
          machine: { id, state: "missing" },
        });
        expect(receipt.stdout).toBe(followed.stdout);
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
    "hold prints the machine and waits for Ctrl-C, leaving the start and refused delete available for lookup",
    () =>
      Effect.gen(function* () {
        const { id, run, spawn } = yield* machineCli;
        const stopped = yield* run(["stop", id]);
        expect(stopped.code, stopped.stderr).toBe(0);

        const retry = yield* run(["retry", id, "--request-id", "early"]);
        expect(retry.stderr).toContain(`retry ${id} refused`);
        expect(retry.stderr).toContain("fresh request ID");

        const child = yield* spawn([
          "hold",
          id,
          "--json",
          "--request-id",
          "wake",
        ]);

        expect(
          yield* decodeJson(MachineJson, yield* firstLine(child))
        ).toMatchObject({
          id,
          state: "running",
          phase: "settled",
        });

        const refused = yield* run(["delete", id, "--request-id", "drop"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`delete ${id} refused`);
        expect(refused.stderr).toContain("destroys the working disk");

        yield* child.kill({ killSignal: "SIGINT" });
        expect(yield* child.exitCode).toBe(130);

        const lookup = yield* run(["operation", "lookup", "drop"]);
        expect(lookup.code).toBe(0);
        expect(lookup.stdout).toContain(`delete ${id} refused`);
        const recorded = yield* run(["operation", "lookup", "drop", "--json"]);
        expect(JSON.parse(recorded.stdout)).toMatchObject({
          refused: {
            _tag: "Held",
            action: "deleteMachine",
            id,
            requestId: "drop",
            next: "releaseOrForce",
          },
        });

        const receipt = yield* run(["operation", "lookup", "wake", "--json"]);
        const reuse = yield* run(["retry", id, "--request-id", "wake"]);
        expect(reuse.stderr).toContain("already bound");
        expect(reuse.stderr).not.toContain("Nothing queued");
        expect(JSON.parse(receipt.stdout)).toMatchObject({
          command: "start",
          status: "succeeded",
          machine: { id },
        });
      })
  );

  it.effect(
    "create returns the ID despite a failed hook, shows why without exposing argv and allows a retry with fresh env",
    () =>
      Effect.gen(function* () {
        const { dir, run, build } = yield* setUp();
        const file = path.join(dir, "api.yml");

        const ready = {
          argv: ["/bin/sh", "-c", 'test "$CHECK" = yes || exit 23'],
          timeoutSeconds: 30,
        };

        yield* write(file, `ready: ${JSON.stringify(ready)}\n`);

        const saved = yield* run([
          "hooks",
          "save",
          file,
          "--request-id",
          "edit1",
          "--json",
        ]);

        expect(JSON.parse(saved.stdout)).toStrictEqual({ savedHooks: "api" });
        const receipt = yield* run(["operation", "lookup", "edit1", "--json"]);
        expect(receipt.stdout).toBe(saved.stdout);

        const got = yield* run(["hooks", "get", "api", "--json"]);
        expect(JSON.parse(got.stdout)).toStrictEqual({
          name: "api",
          ready,
        });

        yield* build;

        const made = yield* run([
          ...create,
          "--hooks",
          "api",
          "--request-id",
          "first",
        ]);

        expect(made.code, made.stderr).toBe(0);
        const id = made.stdout;
        const detail = yield* run(["get", id]);
        expect(fieldsOf(detail.stdout)).toContainEqual(["HOOKS", "api"]);
        const listed = yield* run(["machines"]);
        expect(listed.stdout).toContain("api");
        expect(listed.stdout).toMatch(/Not ready: ready.*23/u);
        const first = yield* run(["operation", "lookup", "first"]);

        for (const text of [made.stderr, detail.stdout, first.stdout]) {
          expect(text).toMatch(/Not ready: ready.*23.*retry/u);
          expect(text).not.toContain("$CHECK");
        }

        const retry = yield* run(
          [
            "retry",
            id,
            "--env",
            "CHECK",
            "--no-wait",
            "--request-id",
            "second",
          ],
          { CHECK: "yes" }
        );

        expect(retry.code, retry.stderr).toBe(0);

        const followed = yield* run([
          "operation",
          "follow",
          retry.stdout,
          "--json",
        ]);

        expect(JSON.parse(followed.stdout)).toMatchObject({
          command: "retry",
          status: "succeeded",
          machine: { id, startup: { _tag: "ready" } },
        });
      })
  );

  it.effect(
    "a client that knows one URL sees generated IDs, and no host in anything it prints of a machine",
    () =>
      Effect.gen(function* () {
        const { run, makeMachine } = yield* setUp(twoHosts);

        const id = yield* makeMachine;
        const json = yield* run(["get", id, "--json"]);

        const outputs = [
          id,
          json.stdout,
          (yield* run(["get", id])).stdout,
          (yield* run(["machines"])).stdout,
          (yield* run(["machines", "--json"])).stdout,
          (yield* run(["stop", id, "--json"])).stdout,
          (yield* run(["start", id])).stdout,
        ];

        expect((yield* decodeJson(MachineJson, json.stdout)).id).toBe(id);
        expect(JSON.parse(json.stdout)).not.toHaveProperty("host");

        for (const output of outputs) {
          expect(output).not.toMatch(/alpha|beta/u);
        }
      })
  );

  it.effect(
    "when a host fills, a build can land on the next host and serve creates",
    () =>
      Effect.gen(function* () {
        const { run, build, client } = yield* setUp({
          ...twoHosts,
          runtime: { runtime: { ramBudgetMib: 8192 } },
        });

        yield* build;
        const big = yield* run(["create", "--snapshot", "web", ...larger]);
        yield* seed(client, { ...web, name: "another" });

        const small = yield* run([
          "create",
          "--snapshot",
          "another",
          ...resources,
        ]);

        const json = yield* run(["get", small.stdout, "--json"]);
        const listed = yield* run(["machines"]);
        const capacity = yield* run(["capacity", "--json"]);

        expect(big).toMatchObject({
          code: 0,
        });
        expect(small).toMatchObject({
          code: 0,
        });
        expect(yield* decodeJson(MachineJson, json.stdout)).toMatchObject({
          id: small.stdout,
          state: "running",
          phase: "settled",
        });
        expect(json.stdout).not.toMatch(/alpha|beta/u);
        expect(listed.stdout).not.toMatch(/alpha|beta|failed/u);
        expect(
          (yield* decodeJson(CapacityJson, capacity.stdout)).usage.filter(
            ({ resource }) => resource === "memoryMiB"
          )
        ).toStrictEqual([
          { host: "alpha", resource: "memoryMiB", used: 8192, limit: 8192 },
          { host: "beta", resource: "memoryMiB", used: 4096, limit: 8192 },
        ]);
      })
  );

  it.effect(
    "hosts and capacity answer for an operator, and say which host is unreachable",
    () =>
      Effect.gen(function* () {
        const { hosts, run, makeMachine } = yield* setUp(twoHosts);

        yield* makeMachine;

        const listed = yield* run(["hosts"]);
        const json = yield* run(["hosts", "--json"]);
        const capacity = yield* run(["capacity"]);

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
              bases: ["ubuntu"],
              platform: "linux",
            },
            {
              id: "beta",
              state: "up",
              runtime: "smolvm",
              bases: ["ubuntu"],
              platform: "linux",
            },
          ],
        });
        expect(
          (yield* decodeJson(HostsJson, json.stdout)).hosts.map(({ id }) => id)
        ).toStrictEqual(["alpha", "beta"]);

        expect(capacity.code).toBe(0);
        expect(capacity.stdout).toMatch(/^alpha\s+ram\s+4G\s+-$/mu);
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
    "a failed create returns its generated ID and the SDK stub agrees on the failed row until deletion",
    () =>
      Effect.gen(function* () {
        const { dir, hosts, machines, run, build } = yield* setUp();
        yield* build;
        hosts[0]?.fake.failNext(
          "create",
          new Internal({ message: "krun EINVAL" })
        );
        const created = yield* run([...create, "--json"]);
        expect(created.code).toBe(1);
        const { error } = decodeJsonError(created.stdout);

        const id = yield* madeId(error);

        const held = yield* run(["get", id, "--json"]);
        const listed = yield* run(["machines"]);

        expect(error.tag).toBe("Internal");
        expect(error.message).toContain("krun EINVAL");
        expect(yield* decodeJson(MachineJson, held.stdout)).toMatchObject({
          id,
          state: "missing",
          phase: "failed",
          error: { _tag: "Internal" },
        });
        expect(listed.stdout).toContain("Internal");

        const stub = yield* Effect.acquireRelease(
          Effect.map(machines.list({}), (rows) =>
            stubServer({ machines: rows })
          ),
          (made) =>
            Effect.promise(async () => {
              await made.dispose();
            })
        );

        const stubDir = path.join(dir, "stub");

        yield* mkdir(stubDir);

        const stubConfig = yield* writeConfig(stubDir);

        const undone = {
          started: "NotFound",
          removed: "answered",
          gone: "NotFound",
        };

        expect(yield* answersOnUndone(id, run)).toStrictEqual(undone);
        expect(
          yield* answersOnUndone(id, (args) =>
            cli([...args, "--config", stubConfig], { server: stub })
          )
        ).toStrictEqual(undone);
      })
  );

  it.effect("a clone keeps the files written by the build", () =>
    Effect.gen(function* () {
      const { dir, hosts, run } = yield* setUp();
      const script = path.join(dir, "build.sh");

      const file = path.join(dir, "web.yaml");

      yield* write(script, buildScript);
      yield* write(file, `${base}build: {script: build.sh}\n`);
      yield* run(["snapshot", "build", file]);

      const { stdout: id } = yield* run(create);

      const ran = yield* read(
        path.join(hosts[0]?.fake.root(id) ?? "", "build-ran")
      );

      expect(ran).toBe("set-up\n");
    })
  );

  it.effect(
    "a create from a snapshot, also at larger sizes, does not repeat the build",
    () =>
      Effect.gen(function* () {
        const { dir, run } = yield* setUp();
        const file = yield* countedSnapshot(dir);
        const built = yield* run(["snapshot", "build", file]);

        const fast = yield* run(create);
        const large = yield* run(["create", "--snapshot", "web", ...larger]);
        const got = yield* run(["get", large.stdout, "--json"]);

        expect(built.code).toBe(0);
        expect(fast.code).toBe(0);
        expect(large.code).toBe(0);
        expect(fast.stdout).not.toBe(large.stdout);
        expect(JSON.parse(got.stdout)).toMatchObject({
          origin: { type: "snapshot", name: "web" },
          memoryMiB: 8192,
        });
        expect(yield* buildRuns(dir)).toBe(1);
      })
  );

  it.effect(
    "a create from a snapshot whose only holder is full fails Capacity, and never moves to a host without the build",
    () =>
      Effect.gen(function* () {
        const { dir, hosts, run } = yield* setUp(twoHosts);
        yield* run(["snapshot", "build", yield* countedSnapshot(dir)]);

        const holds = ({ fake }: (typeof hosts)[number]) =>
          fake.calls.some((call) => call.startsWith("publish "));

        const holder = hosts.filter(holds);
        const others = hosts.filter((host) => !holds(host));

        for (const { fake } of holder) {
          fake.failNext("admit", new Capacity({ message: "full" }));
        }

        const refused = yield* run([...create, "--json"]);

        expect([holder.length, others.length]).toStrictEqual([1, 1]);
        expect(refused.code).toBe(1);
        const { error } = decodeJsonError(refused.stdout);
        expect(error).toMatchObject({
          tag: "Capacity",
          terminal: true,
          retryable: false,
          action: "createMachine",
        });
        expect(error).toHaveProperty("made");
        expect(error).toHaveProperty("operationId");
        expect(
          others.flatMap(({ fake }) =>
            fake.calls.filter((call) => call.startsWith("create "))
          )
        ).toStrictEqual([]);
        expect(yield* buildRuns(dir)).toBe(1);
      })
  );

  it.effect(
    "resize grows a running machine by a restart and a stopped one in place, refuses shrinkage, and capacity counts only running machines",
    () =>
      Effect.gen(function* () {
        const { client, run, makeMachine } = yield* setUp();

        const id = yield* makeMachine;
        yield* client.holdMachine({ id });

        const hot = yield* run(["resize", id, ...larger, "--force"]);

        const held = yield* run(["capacity", "--json"]);

        yield* run(["stop", id]);

        const cold = yield* run([
          "resize",
          id,
          "--cpu",
          "8",
          "--memory-mib",
          "16384",
          "--disk-gib",
          "149",
        ]);

        const idle = yield* run(["capacity", "--json"]);

        const smaller = yield* run(["resize", id, ...larger, "--json"]);

        expect(hot).toMatchObject({
          code: 0,
          stdout: `${id}: 4 vCPUs, 8G RAM, 80G disk`,
        });
        expect(yield* used(held.stdout)).toStrictEqual([
          ["cpu", 4],
          ["memoryMiB", 8192],
        ]);
        expect(cold).toMatchObject({
          code: 0,
          stdout: `${id}: 8 vCPUs, 16G RAM, 149G disk`,
        });
        expect(yield* used(idle.stdout)).toStrictEqual([
          ["cpu", 0],
          ["memoryMiB", 0],
        ]);
        expect(decodeJsonError(smaller.stdout).error.tag).toBe("Unsizable");
      })
  );

  it.effect(
    "with every host full a create fails as a retryable Capacity without a machine, and capacity shows the limit",
    () =>
      Effect.gen(function* () {
        const { run, build } = yield* setUp({
          runtime: { runtime: { ramBudgetMib: 8192 } },
        });

        yield* build;
        const first = yield* run(["create", "--snapshot", "web", ...larger]);
        const second = yield* run([...create, "--json"]);
        const { error } = decodeJsonError(second.stdout);

        expect(error).not.toHaveProperty("made");
        expect(error).not.toHaveProperty("operationId");
        const capacity = yield* run(["capacity", "--json"]);

        expect(first).toMatchObject({ code: 0 });
        expect(error).toMatchObject({
          tag: "Capacity",
          retryable: true,
        });
        expect(
          (yield* decodeJson(CapacityJson, capacity.stdout)).usage
        ).toContainEqual({
          host: "smolvm",
          resource: "memoryMiB",
          used: 8192,
          limit: 8192,
        });
      })
  );

  it.effect(
    "a guest reset mid-response reaches the forwarded client as a reset, not a complete reply",
    () =>
      Effect.gen(function* () {
        const { id, spawn } = yield* machineCli;

        const service = createServer((peer) => {
          peer.once("data", () => {
            peer.resetAndDestroy();
          });
          peer.write("partial");
        });

        yield* Effect.addFinalizer(() => Effect.sync(() => service.close()));
        service.listen(0, "127.0.0.1");
        yield* Effect.promise(async () => {
          await once(service, "listening");
        });
        const address = service.address();

        if (address === null || Predicate.isString(address)) {
          throw new Error("expected a TCP listener");
        }

        const child = yield* spawn([
          "forward",
          id,
          String(address.port),
          "--json",
        ]);

        const line = yield* firstLine(child);

        const local = yield* decodeJson(
          Schema.Struct({
            host: Schema.Literal("127.0.0.1"),
            port: Schema.Int,
          }),
          line
        );

        const client = connect(local);
        yield* Effect.addFinalizer(() => Effect.sync(() => client.destroy()));
        client.once("data", () => {
          client.write("reset");
        });
        yield* Effect.promise(async () => {
          await expect(buffer(client)).rejects.toMatchObject({
            code: "ECONNRESET",
          });
        });
      })
  );

  it.effect(
    "file transfers preserve raw bytes and replace only regular destinations on success",
    () =>
      Effect.gen(function* () {
        const { call, id, input, dir } = yield* machineCli;
        const fs = yield* FileSystem.FileSystem;
        const remote = path.join(dir, "guest $file");
        const output = path.join(dir, "copy");
        const saved = path.join(dir, "old");

        const upload = (local: string) =>
          call(["file", "upload", id, local, remote]);

        const download = (local: string, ...args: string[]) =>
          call(["file", "download", id, remote, local, ...args]);

        yield* fs.writeFile(path.join(dir, "input"), input);
        const sent = yield* upload("input");
        expect(sent.code, sent.stderr).toBe(0);
        const invalid = yield* call(["file", "upload", "absent", "-", remote]);
        expect(invalid.code).toBe(1);
        expect(invalid.stderr).toContain("regular file");
        expect(yield* download("-")).toStrictEqual({
          code: 0,
          stdout: input,
          stderr: "",
        });

        yield* write(saved, "original");
        yield* fs.symlink(saved, output);
        expect((yield* download("copy")).code).toBe(1);
        yield* fs.remove(output);
        yield* fs.link(saved, output);

        const before = yield* fs.readDirectory(dir);
        const refused = yield* download("copy", "--user", "cbx-no-such-user");
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("user");
        expect(refused.stdout).toHaveLength(0);
        expect(yield* read(output)).toBe("original");
        expect(yield* fs.readDirectory(dir)).toStrictEqual(before);

        const received = yield* download("copy");
        expect(received.code, received.stderr).toBe(0);
        expect(yield* fs.readFile(output)).toStrictEqual(input);
        expect((yield* fs.stat(output)).mode & 0o777).toBe(0o600);
        expect(yield* read(saved)).toBe("original");
      })
  );

  it.effect(
    "a held terminal outlives the CLI, receives UTF-8 without an extra newline and returns a base64 tail",
    () =>
      Effect.gen(function* () {
        const { call, run, id } = yield* machineCli;

        const missing = yield* call([
          "terminal",
          "run",
          id,
          "--",
          "/no-such-program",
        ]);

        expect(missing.code).toBe(1);
        expect(missing.stderr).toContain("invalid_request");

        const started = yield* call([
          "terminal",
          "run",
          id,
          "--keep-awake",
          "--env",
          "TOKEN",
          "--",
          "sh",
          "-c",
          'read -r line; printf "%s:%s" "$TOKEN" "$line"; exit 17',
        ]);

        expect(started.code, started.stderr).toBe(0);
        expect(started.stderr).toBe("");

        const stopped = yield* run(["stop", id, "--json"]);
        expect(decodeJsonError(stopped.stdout).error.tag).toBe("Held");

        const target = [id, started.stdout.toString().trim()];

        for (const text of ["æ", "x\n"]) {
          const sent = yield* call(["terminal", "send", ...target, text]);
          expect(sent.code, sent.stderr).toBe(0);
        }

        const result = yield* call([
          "terminal",
          "follow",
          ...target,
          "--max-bytes",
          "7",
          "--timeout-ms",
          "5000",
        ]);

        expect(result.code, result.stderr).toBe(0);

        const tail = yield* decodeJson(
          Schema.Struct({
            data: Schema.String,
            next: Schema.Natural,
            exit: Schema.Struct({ code: Schema.Int }),
          }),
          result.stdout.toString()
        );

        expect(tail).toMatchObject({
          data: Buffer.from("t=1:æx").toString("base64"),
          exit: { code: 17 },
        });

        const end = yield* call([
          "terminal",
          "follow",
          ...target,
          "--after",
          String(tail.next),
        ]);

        expect(JSON.parse(end.stdout.toString())).toMatchObject({
          data: "",
          next: tail.next,
          gap: 0,
        });
      })
  );

  it.effect(
    "exec preserves the pipes, status, environment and working directory, and distinguishes a stopped machine",
    () =>
      Effect.gen(function* () {
        const { run, call, id, input } = yield* machineCli;
        const exec = (args: readonly string[]) => call(["exec", id, ...args]);

        const plain = yield* exec([
          "--cwd",
          "/",
          "--env",
          "TOKEN",
          "--env",
          "EMPTY",
          "--env",
          "MODE=a=b",
          "--stdin",
          "--",
          "sh",
          "-uc",
          'cat; printf "%s:%s:%s:%s" "$PWD" "$TOKEN" "$EMPTY" "$MODE" >&2; exit 3',
        ]);

        expect(plain).toStrictEqual({
          code: 3,
          stdout: input,
          stderr: "/:t=1::a=b",
        });

        const json = yield* exec([
          "--json",
          "--",
          "sh",
          "-c",
          "cat; printf a; printf b >&2; kill -TERM $$",
        ]);

        expect(json.code).toBe(143);
        expect(json.stderr).toBe("");

        const lines = json.stdout
          .toString()
          .trimEnd()
          .split("\n")
          .map((line): unknown => JSON.parse(line));

        expect(lines.pop()).toStrictEqual({ _tag: "Signaled", signal: 15 });
        expect(lines).toHaveLength(2);
        expect(lines).toContainEqual({ _tag: "Stdout", data: "YQ==" });
        expect(lines).toContainEqual({ _tag: "Stderr", data: "Yg==" });

        const refused = yield* exec([
          "--user",
          "cbx-no-such-user",
          "--json",
          "--",
          "true",
        ]);

        expect(refused.code).toBe(1);
        expect(JSON.parse(refused.stdout.toString())).toStrictEqual({
          _tag: "NotStarted",
          reason: "user",
        });

        const timed = yield* exec(["--timeout", "1s", "--", "sleep", "30"]);
        expect(timed.code).toBe(124);

        yield* run(["stop", id]);

        const stopped = yield* exec(["--json", "--", "true"]);

        expect(stopped.code).toBe(1);
        expect(decodeJsonError(stopped.stdout.toString()).error).toMatchObject({
          tag: "WrongState",
          state: "stopped",
        });
      })
  );

  it.effect(
    "a request for a machine whose host is down waits for it, its --timeout ending the wait saying the request is saved, and the machine still reads",
    () =>
      Effect.gen(function* () {
        const { hosts, run, makeMachine } = yield* setUp();

        const id = yield* makeMachine;
        yield* hosts[0]?.dispose ?? Effect.void;

        const stopped = yield* run(["stop", id, "--json", "--timeout", "1s"]);

        const held = yield* run(["get", id, "--json"]);
        const { error } = decodeJsonError(stopped.stdout);

        expect(stopped.code).toBe(1);
        expect(error).toMatchObject({
          tag: "Unavailable",
          retryable: false,
          readOnly: false,
        });
        expect(error.message).toContain("the request is saved");
        const blocked = yield* run(["stop", id, "--force"]);
        expect(blocked.code).toBe(1);
        expect(blocked.stderr).toContain(`stop ${id} refused`);
        expect(blocked.stderr).toContain(
          `follow operation ${error.operationId}`
        );
        expect(held.code).toBe(0);
        expect(yield* decodeJson(MachineJson, held.stdout)).toMatchObject({
          id,
          phase: "waiting",
        });
      })
  );
});
