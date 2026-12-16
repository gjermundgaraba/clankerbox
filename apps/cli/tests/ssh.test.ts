import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, layer } from "@effect/vitest";
import {
  clientOf,
  createWithLogin,
} from "@gjermundgaraba/clankerbox-server/testing";
import {
  Duration,
  Effect,
  Layer,
  PlatformError,
  Redacted,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import {
  capture,
  cli,
  decodeJsonError,
  fakeSpawner,
  testFirstBytesWithin,
  setUp,
  sizes,
} from "./support.ts";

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

const setup = () =>
  Effect.gen(function* () {
    const { config, url } = yield* setUp();
    const client = yield* clientOf(url);
    const made = yield* createWithLogin(client, "dev");

    return { config, made };
  });

const proxied = (
  serve: (socket: Socket) => void,
  stdin: Stream.Stream<Uint8Array>,
  destination = "dev"
) =>
  Effect.gen(function* () {
    const { config, made } = yield* setup();
    yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const listening = createServer(serve);

        listening.listen(made.ssh?.port, "127.0.0.1", () => {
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

    const { stdio, output } = capture(stdin);

    const run = yield* cli(["ssh-proxy", "--config", config, destination], {
      stdio,
    });

    return { ...run, received: output() };
  }).pipe(Effect.scoped);

describe("ssh", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "ssh runs ssh pinned to the machine, as its user, with its checks of a quiet endpoint ahead of the caller's args, and removes the known-hosts file after",
      () =>
        Effect.gen(function* () {
          const { config, made } = yield* setup();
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
            { spawner: ssh.layer }
          );

          const [spawned] = ssh.spawned;

          expect(code).toBe(0);
          expect(spawned?.command).toBe("ssh");
          expect(spawned?.knownHosts).toBe(`dev ${made.hostKey}\n`);
          expect(spawned?.args.slice(0, 2)).toStrictEqual(["-l", "admin"]);
          expect(spawned?.args).toContain("ConnectTimeout=15");
          expect(spawned?.args.slice(-8)).toStrictEqual([
            "127.0.0.1",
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
        const { config } = yield* setup();
        const ssh = fakeSsh(0);

        const { code } = yield* cli(["ssh", "ops@dev", "--config", config], {
          spawner: ssh.layer,
        });

        expect(code).toBe(0);
        expect(ssh.spawned[0]?.args.slice(0, 2)).toStrictEqual(["-l", "ops"]);
        expect(ssh.spawned[0]?.args).toContain("127.0.0.1");
      })
    );

    it.effect(
      "ssh exits with ssh's exit code, through Exited's errorExitCode and the default teardown",
      () =>
        Effect.gen(function* () {
          const { config } = yield* setup();

          const { code } = yield* cli(["ssh", "dev", "--config", config], {
            spawner: fakeSsh(255).layer,
          });

          expect(code).toBe(255);
        })
    );

    it.effect(
      "ssh into a machine that isn't a target fails with its reason and runs no ssh",
      () =>
        Effect.gen(function* () {
          const { config, run } = yield* setUp();
          yield* run(["create", "dev", ...sizes]);

          const ssh = fakeSsh(0);

          const { code, stderr } = yield* cli(
            ["ssh", "dev", "--config", config],
            {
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
        const { config } = yield* setup();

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
