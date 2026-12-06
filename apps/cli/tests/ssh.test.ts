import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, layer } from "@effect/vitest";
import { Http, Internal } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  machine,
  stubServer,
} from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import type {
  Refusals,
  StubServer,
  StubServerOptions,
} from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import {
  Duration,
  Effect,
  Layer,
  PlatformError,
  Predicate,
  Redacted,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { afterEach, expect } from "vite-plus/test";

import {
  cleanup,
  cli,
  decodeJsonError,
  fakeSpawner,
  testFirstBytesWithin,
  writeConfig,
} from "./support.ts";

const stubs: StubServer[] = [];

interface Spawned {
  readonly command: string;
  readonly args: readonly string[];
  readonly knownHosts: string;
  readonly knownHostsFile: string;
}

const fakeSsh = (code: number) =>
  fakeSpawner(code, (command) =>
    Effect.sync((): Spawned => {
      const args = command.args.map((arg) =>
        Redacted.isRedacted(arg) ? Redacted.value(arg) : arg
      );

      const option = args.find((arg) => arg.startsWith("UserKnownHostsFile="));

      const knownHostsFile = option?.slice("UserKnownHostsFile=".length) ?? "";

      return {
        command: command.command,
        args,
        knownHosts: readFileSync(knownHostsFile, "utf-8"),
        knownHostsFile,
      };
    })
  );

const reachable = machine("dev", {
  ssh: { user: "admin", host: "100.64.0.7", port: 10_022 },
  hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample root@dev",
});

const everyWriteRefused: Refusals = Object.fromEntries(
  Http.actions
    .filter(({ readOnly }) => !readOnly)
    .map(({ name }) => [
      name,
      new Internal({ message: `this server takes no ${name}` }),
    ])
);

const setup = (held = reachable, options?: StubServerOptions) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const config = yield* writeConfig(dir);

    const server = stubServer({ ...options, machines: [held] });

    stubs.push(server);

    return { config, server };
  });

const proxied = (
  serve: (socket: Socket) => void,
  stdin: Stream.Stream<Uint8Array>,
  destination = "dev"
) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const listening = createServer(serve);

        listening.listen(0, "127.0.0.1", () => {
          resume(Effect.succeed(listening));
        });
      }),
      (listening) =>
        Effect.callback<undefined>((resume) => {
          listening.close(() => {
            resume(Effect.undefined);
          });
        })
    );

    const address = server.address();

    const port =
      address === null || Predicate.isString(address) ? 0 : address.port;

    const dir = yield* scratch;
    const config = yield* writeConfig(dir);

    const stub = stubServer({
      machines: [
        machine("dev", {
          ssh: { user: "admin", host: "127.0.0.1", port },
          hostKey: "ssh-ed25519 AAAA",
        }),
      ],
    });

    stubs.push(stub);

    const received: string[] = [];

    const stdio = Stdio.layerTest({
      stdin,
      stdout: () =>
        Sink.forEachArray((chunks) =>
          Effect.sync(() => {
            received.push(...chunks.map(String));
          })
        ),
    });

    const run = yield* cli(["ssh-proxy", "--config", config, destination], {
      server: stub,
      stdio,
    });

    return { ...run, received: received.join("") };
  }).pipe(Effect.scoped);

describe("ssh", () => {
  afterEach(async () => {
    await cleanup(stubs);
  });

  layer(NodeServices.layer)((it) => {
    it.effect(
      "ssh runs ssh pinned to the machine, as its user, with its checks of a quiet endpoint ahead of the caller's args, and removes the known-hosts file after",
      () =>
        Effect.gen(function* () {
          const { config, server } = yield* setup();
          const ssh = fakeSsh(0);

          const { code } = yield* cli(
            [
              "ssh",
              "dev",
              "--config",
              config,
              "--",
              "-L",
              "8080:localhost:80",
              "uptime",
            ],
            { server, spawner: ssh.layer }
          );

          const [spawned] = ssh.spawned;

          expect(code).toBe(0);
          expect(spawned?.command).toBe("ssh");
          expect(spawned?.knownHosts).toBe(
            "dev ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample\n"
          );
          expect(spawned?.args.slice(0, 2)).toStrictEqual(["-l", "admin"]);
          expect(spawned?.args).toContain("ConnectTimeout=15");
          expect(spawned?.args.slice(-8)).toStrictEqual([
            "100.64.0.7",
            "-o",
            "ServerAliveInterval=30",
            "-o",
            "ServerAliveCountMax=4",
            "-L",
            "8080:localhost:80",
            "uptime",
          ]);
          expect(existsSync(spawned?.knownHostsFile ?? "")).toBe(false);
        })
    );

    it.effect("ssh USER@MACHINE logs in to the machine as that user", () =>
      Effect.gen(function* () {
        const { config, server } = yield* setup();
        const ssh = fakeSsh(0);

        const { code } = yield* cli(["ssh", "ops@dev", "--config", config], {
          server,
          spawner: ssh.layer,
        });

        expect(code).toBe(0);
        expect(ssh.spawned[0]?.args.slice(0, 2)).toStrictEqual(["-l", "ops"]);
        expect(ssh.spawned[0]?.args).toContain("100.64.0.7");
      })
    );

    it.effect(
      "ssh exits with ssh's exit code, through Exited's errorExitCode and the default teardown",
      () =>
        Effect.gen(function* () {
          const { config, server } = yield* setup();

          const { code } = yield* cli(["ssh", "dev", "--config", config], {
            server,
            spawner: fakeSsh(255).layer,
          });

          expect(code).toBe(255);
        })
    );

    it.effect(
      "ssh into a machine that isn't a target fails with its reason and runs no ssh",
      () =>
        Effect.gen(function* () {
          const { config, server } = yield* setup(
            machine("dev", { state: "stopped" })
          );

          const ssh = fakeSsh(0);

          const { code, stderr } = yield* cli(
            ["ssh", "dev", "--config", config],
            {
              server,
              spawner: ssh.layer,
            }
          );

          expect(code).toBe(1);
          expect(stderr).toContain(
            "clankerbox: WrongState: dev has no SSH login"
          );
          expect(ssh.spawned).toStrictEqual([]);
        })
    );

    it.effect("ssh that can't be started is SpawnFailed, naming ssh", () =>
      Effect.gen(function* () {
        const { config, server } = yield* setup();

        const missing = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.fail(
              PlatformError.badArgument({
                module: "ChildProcess",
                method: "spawn",
                description: "ssh: not found",
              })
            )
          )
        );

        const { code, stdout } = yield* cli(
          ["ssh", "dev", "--json", "--config", config],
          {
            server,
            spawner: missing,
          }
        );

        expect(code).toBe(1);

        const { error } = decodeJsonError(stdout);

        expect(error).toMatchObject({ tag: "SpawnFailed", retryable: false });
        expect(error.message).toContain("couldn't run ssh");
      })
    );

    it.effect(
      "ssh-known-hosts only reads: it prints the machine's host key under the name ssh asked for from a server that takes no write",
      () =>
        Effect.gen(function* () {
          const { config, server } = yield* setup(reachable, {
            refuse: everyWriteRefused,
          });

          const { code, stdout } = yield* cli(
            ["ssh-known-hosts", "--config", config, "dev", "dev"],
            { server }
          );

          const write = yield* cli(["stop", "--config", config, "dev"], {
            server,
          });

          expect(code).toBe(0);
          expect(stdout).toBe(
            "dev ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample"
          );
          expect(write.code).toBe(1);
          expect(write.stderr).toContain("this server takes no stopMachine");
        })
    );

    it.effect(
      "ssh-known-hosts drops the .cbx ssh was given to find the machine, and keeps the name ssh asked for",
      () =>
        Effect.gen(function* () {
          const { config, server } = yield* setup();

          const { code, stdout } = yield* cli(
            ["ssh-known-hosts", "--config", config, "dev.cbx", "dev.cbx"],
            { server }
          );

          expect(code).toBe(0);
          expect(stdout).toBe(
            "dev.cbx ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample"
          );
        })
    );

    it.effect(
      "ssh-proxy to a machine that isn't a target fails with its reason",
      () =>
        Effect.gen(function* () {
          const { config, server } = yield* setup(
            machine("dev", { state: "stopped" })
          );

          const { code, stderr } = yield* cli(
            ["ssh-proxy", "--config", config, "dev"],
            {
              server,
            }
          );

          expect(code).toBe(1);
          expect(stderr).toContain(
            "clankerbox: WrongState: dev has no SSH login"
          );
        })
    );
  });

  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "ssh-proxy carries stdin to the machine's endpoint and its replies to stdout, until it closes",
      () =>
        Effect.gen(function* () {
          const { code, stderr, received } = yield* proxied(
            (socket) => {
              socket.write("SSH-2.0-machine\r\n");
              socket.on("data", (data) => {
                socket.write(`echo ${data.toString()}`);
              });
              socket.on("end", () => {
                socket.end();
              });
            },
            Stream.make(new TextEncoder().encode("SSH-2.0-client"))
          );

          expect(stderr).toBe("");
          expect(code).toBe(0);
          expect(received).toBe("SSH-2.0-machine\r\necho SSH-2.0-client");
        })
    );

    it.effect(
      "ssh-proxy to an endpoint that takes the connection and sends nothing fails in its bound, naming the machine and the endpoint, also while ssh sends its banner",
      () =>
        Effect.gen(function* () {
          const [took, { code, stderr }] = yield* Effect.timed(
            proxied(
              (socket) => {
                socket.on("data", () => {});
              },
              Stream.concat(
                Stream.make(
                  new TextEncoder().encode("SSH-2.0-OpenSSH_9.9\r\n")
                ),
                Stream.never
              )
            )
          );

          expect(code).toBe(1);
          expect(stderr).toMatch(
            /Unavailable: the SSH endpoint of dev at 127\.0\.0\.1:\d+ sent nothing within 1s: its host may not be answering; see clankerbox get dev/u
          );
          expect(Duration.toMillis(took)).toBeLessThan(
            Duration.toMillis(testFirstBytesWithin) + 3000
          );
        }),
      10_000
    );

    it.effect("ssh-proxy reaches the machine a .cbx destination names", () =>
      Effect.gen(function* () {
        const { code, received } = yield* proxied(
          (socket) => {
            socket.end("hello");
          },
          Stream.empty,
          "dev.cbx"
        );

        expect(code).toBe(0);
        expect(received).toBe("hello");
      })
    );

    it.effect(
      "ssh-proxy passes on the end of stdin even when it comes before the connection",
      () =>
        Effect.gen(function* () {
          const { code, received } = yield* proxied((socket) => {
            socket.on("data", () => {});
            socket.on("end", () => {
              socket.end("bye");
            });
          }, Stream.empty);

          expect(code).toBe(0);
          expect(received).toBe("bye");
        })
    );
  });
});
