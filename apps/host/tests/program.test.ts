import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Client } from "@gjermundgaraba/clankerbox-sdk";
import { exec, http, session } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  chmod,
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Schedule,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { image, fakeBoat } from "./fake-boat.ts";
import { initialSizes } from "./sizes.ts";

const program = (app: "host" | "server", installed: string | undefined) =>
  installed !== undefined && installed !== ""
    ? { command: installed, args: [] }
    : {
        command: "vpx",
        args: [path.join(import.meta.dirname, "../..", app, "src", "main.ts")],
      };

const hostProgram = program("host", process.env["CLANKERBOX_HOST_PROGRAM"]);

const serverProgram = program(
  "server",
  process.env["CLANKERBOX_SERVER_PROGRAM"]
);

const stopBound = Duration.seconds(3);

const approval =
  /^clankerbox-server host approve boat (?<verifier>[a-f0-9]{64}) --config server\.json$/u;

const approve = Effect.fnUntraced(function* (
  stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  serverConfig: string
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const received = yield* Deferred.make<string>();

  const lines = yield* stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const verifier = approval.exec(line)?.groups?.["verifier"];

      return verifier === undefined
        ? Effect.void
        : Deferred.succeed(received, verifier);
    }),
    Effect.forkScoped
  );

  const verifier = yield* Effect.raceFirst(
    Deferred.await(received),
    Effect.andThen(Fiber.join(lines), Effect.die("join printed no approval"))
  );

  return yield* spawner.exitCode(
    ChildProcess.make(serverProgram.command, [
      ...serverProgram.args,
      "host",
      "approve",
      "boat",
      verifier,
      "--config",
      serverConfig,
    ])
  );
});

const startCommand = Effect.fnUntraced(function* (
  controlPlane: { readonly socket: string },
  termed: string
) {
  const client = yield* Client.make(controlPlane);
  yield* client.listHosts().pipe(
    Effect.filterOrFail(
      ([boat]) => boat?.state === "up",
      () => "host offline"
    ),
    Effect.retry({
      schedule: Schedule.spaced(Duration.millis(100)),
      times: 600,
    })
  );

  yield* client.createSnapshot({
    name: "web",
    source: { type: "base", platform: "linux", name: "ubuntu" },
    ...initialSizes,
  });

  const { machine } = yield* client.createMachine({
    snapshot: "web",
    ...initialSizes,
  });

  const connected = yield* session(controlPlane, machine.id);
  const ready = yield* Deferred.make<undefined>();

  const command = yield* Effect.forkScoped(
    exec(connected, {
      argv: [
        "/bin/sh",
        "-c",
        `trap 'echo termed >"$1"; exit 0' TERM; echo ready; sleep 30 & wait`,
        "command",
        termed,
      ],
      stdout: () => Effect.asVoid(Deferred.succeed(ready, undefined)),
      stderr: () => Effect.void,
    })
  );

  yield* Effect.raceFirst(
    Deferred.await(ready),
    Effect.andThen(
      Fiber.join(command),
      Effect.die("command exited before ready")
    )
  );
});

layer(Layer.merge(NodeServices.layer, http), { excludeTestServices: true })(
  (it) => {
    it.effect(
      "on SIGTERM the host ends a session command with TERM before exiting 130",
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;
          const fake = yield* fakeBoat({ dir: path.join(dir, "boat") });

          const ssh = path.join(dir, "ssh");
          yield* write(
            ssh,
            [
              "#!/bin/sh",
              "for remote; do",
              '  case "$remote" in HostKeyAlias=bx_*) export CLANKERBOX_ROOT="${0%/*}/boat/sandboxes/${remote#*=}" ;; esac',
              "done",
              'test -d "${CLANKERBOX_ROOT:?}" || exit 1',
              'PATH="${0%/*}/boat/bin:$PATH" exec /bin/sh -c "$remote"',
            ].join("\n")
          );
          yield* chmod(ssh, 0o700);

          const controlPlane = { socket: path.join(dir, "server.sock") };
          const serverConfig = path.join(dir, "server.json");
          const stateDir = path.join(dir, "server");
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(stateDir, { mode: 0o700 });
          yield* fs.writeFileString(path.join(stateDir, "hosts"), "", {
            mode: 0o600,
          });
          yield* write(
            serverConfig,
            JSON.stringify({ listen: controlPlane, stateDir })
          );

          const config = path.join(dir, "host.json");
          const termed = path.join(dir, "termed");

          yield* write(path.join(dir, "key"), `${fake.apiKey}\n`);
          yield* write(
            config,
            JSON.stringify({
              id: "boat",
              controlPlane,
              stateDir: "state",
              bases: { ubuntu: image },
              runtime: {
                boat: {
                  apiKeyFile: path.join(dir, "key"),
                  api: fake.url,
                },
              },
            })
          );

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

          const host = yield* spawner.spawn(
            ChildProcess.make(
              hostProgram.command,
              [...hostProgram.args, "join", "--config", config],
              {
                env: {
                  PATH: `${dir}:${process.env["PATH"]}`,
                },
                extendEnv: true,
                forceKillAfter: stopBound,
              }
            )
          );

          expect(yield* approve(host.stdout, serverConfig)).toBe(0);
          yield* spawner.spawn(
            ChildProcess.make(
              serverProgram.command,
              [...serverProgram.args, "--config", serverConfig],
              {
                forceKillAfter: stopBound,
              }
            )
          );

          yield* startCommand(controlPlane, termed);

          const [took, code] = yield* Effect.timed(
            Effect.andThen(
              host.kill({ forceKillAfter: stopBound }),
              Effect.match(host.exitCode, {
                onFailure: ({ message }) => message,
                onSuccess: (exited) => exited,
              })
            )
          );

          expect(code).toBe(130);
          expect(Duration.toMillis(took)).toBeLessThan(
            Duration.toMillis(stopBound)
          );
          expect(yield* read(termed)).toBe("termed\n");
        }),
      120_000
    );
  }
);
