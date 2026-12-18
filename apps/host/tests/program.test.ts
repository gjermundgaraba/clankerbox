import path from "node:path";

import { hashToken } from "@clankerbox/serving/callers";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { version, versionHeader } from "@gjermundgaraba/clankerbox-sdk";
import {
  chmod,
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  testTls,
  hostToken,
  postTo,
} from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { Redacted, Duration, Effect, Layer, Schedule } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { provisioner } from "../src/connection.ts";
import { Runtime } from "../src/runtime.ts";
import { image, fakeBoat } from "./fake-boat.ts";
import { runningCommand } from "./operations-kit.ts";
import { initialSizes } from "./sizes.ts";
import { freePort } from "./support.ts";

const installed = process.env["CLANKERBOX_HOST_PROGRAM"];

const program =
  installed === undefined || installed === ""
    ? ["vpx", path.join(import.meta.dirname, "..", "src", "main.ts")]
    : [installed];

const stopBound = Duration.seconds(3);

const post = postTo("host", {
  [versionHeader]: version,
  authorization: `Bearer ${Redacted.value(hostToken)}`,
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "on SIGTERM the host ends a session command with TERM before exiting 130",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;

        const fake = yield* fakeBoat({ dir: path.join(dir, "boat") });

        const machine = {
          name: "dev",
          instance: "1".repeat(32),
          ...initialSizes,
        };

        const { handle } = yield* Effect.gen(function* () {
          const runtime = yield* Runtime;

          const made = yield* runtime.make(
            machine,
            { _tag: "image", image },
            10_022
          );

          const provision = yield* provisioner(runtime);
          yield* provision({ ...machine, handle: made.handle });

          return made;
        }).pipe(
          Effect.provide(
            fake.layer.pipe(Layer.provide(NodeHttpClient.layerNodeHttp))
          )
        );

        const root = yield* Effect.orDie(
          Effect.fromNullishOr(fake.sandboxes.get(handle)?.root)
        );

        const ssh = path.join(root, "ssh");
        yield* write(
          ssh,
          [
            "#!/bin/sh",
            'export CLANKERBOX_ROOT="${0%/*}"',
            "for remote; do :; done",
            'sudo() { shift 2; exec "$@"; }',
            'eval "$remote"',
          ].join("\n")
        );
        yield* chmod(ssh, 0o700);

        yield* write(path.join(dir, "cert"), testTls.cert);
        yield* write(path.join(dir, "tls-key"), testTls.key);
        yield* write(
          path.join(dir, "callers"),
          `plane ${Buffer.from(hashToken(Redacted.value(hostToken))).toString(
            "hex"
          )}`
        );
        const port = yield* freePort;
        const url = `https://127.0.0.1:${port}`;
        const config = path.join(dir, "host.json");
        const termed = path.join(dir, "termed");

        yield* write(path.join(dir, "key"), `${fake.apiKey}\n`);
        yield* write(
          config,
          JSON.stringify({
            id: "boat",
            listen: {
              address: "127.0.0.1",
              port,
              callers: "callers",
              tls: { cert: "cert", key: "tls-key" },
            },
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
        const [command = "", ...args] = program;

        const host = yield* spawner.spawn(
          ChildProcess.make(command, [...args, "--config", config], {
            env: {
              PATH: `${root}:${process.env["PATH"]}`,
            },
            extendEnv: true,
            forceKillAfter: stopBound,
          })
        );

        yield* post(url, "readHost", {}).pipe(
          Effect.filterOrFail(({ status }) => status === 200),
          Effect.retry({
            schedule: Schedule.spaced(Duration.millis(100)),
            times: 600,
          }),
          Effect.catch(() =>
            Effect.die("the host program never answered readHost")
          )
        );

        yield* runningCommand(
          url,
          { ...machine, handle },
          `echo termed >"${termed}"; exit 0`
        );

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
});
