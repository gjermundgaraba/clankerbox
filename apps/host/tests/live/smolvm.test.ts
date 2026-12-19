import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Handle, Operation, Report } from "@clankerbox/host-contract";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import type { Sizes } from "@gjermundgaraba/clankerbox-sdk";
import {
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Schedule,
  Stream,
} from "effect";
import { expect } from "vite-plus/test";

import { hostLayer } from "../../src/composition/host.ts";
import { Operations } from "../../src/operations.ts";
import * as Smolvm from "../../src/platform/smolvm/smolvm.ts";
import { Runtime, stateIn } from "../../src/runtime.ts";
import type { Target } from "../../src/runtime.ts";
import { initialSizes, grownSizes } from "../sizes.ts";
import { hostConfig, loopbackServer } from "../support.ts";
import { liveMode } from "./mode.ts";

const prefix = process.env["SMOLVM_PREFIX"] ?? "";

const live = liveMode === "full" && prefix !== "";

const image =
  "mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7";

const hostId = "smolvm-live";

const sized: Sizes = initialSizes;

const instanceOf = (name: string) =>
  Buffer.from(name).toString("hex").padEnd(32, "0").slice(0, 32);

const refOf = (name: string, handle?: Handle, sizes = sized) => ({
  name,
  instance: instanceOf(name),
  ...sizes,
  ...(handle === undefined ? {} : { handle }),
});

const markers = "/root/marker /workspace/marker";

const onHost = Effect.gen(function* () {
  const state = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(path.join(tmpdir(), "cbx-smolvm-"))),
    (folder) =>
      Effect.sync(() => {
        rmSync(folder, { recursive: true, force: true });
      })
  );

  const config = {
    ...hostConfig(state, hostId),
    bases: new Map([["ubuntu", image]]),
  };

  const context = yield* Layer.build(
    hostLayer(config, Smolvm.layer({ prefix }, config), loopbackServer()).pipe(
      Layer.provide(NodeHttpClient.layerNodeHttp),
      Layer.provide(NodeServices.layer)
    )
  );

  return {
    state,
    runtime: Context.get(context, Runtime),
    operations: Context.get(context, Operations),
  };
});

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/pack_export.rs#L942-L981
const exportHelper = (state: string) => {
  const root = path.join(
    Smolvm.pathsIn(state).dataDir,
    ".cache",
    "smolvm",
    "vms"
  );

  return Effect.sync(() => {
    const [marker] = globSync("*/.export-scratch", { cwd: root });

    if (marker === undefined) {
      return;
    }

    const dir = path.join(root, path.dirname(marker));

    if (
      !existsSync(path.join(dir, "agent.sock")) ||
      !existsSync(path.join(dir, "agent.pid"))
    ) {
      return;
    }

    const pid = Number(
      readFileSync(path.join(dir, "agent.pid"), "utf8").split("\n")[0]
    );

    return pid > 0 ? pid : undefined;
  }).pipe(
    Effect.repeat({
      until: (pid) => pid !== undefined,
      schedule: Schedule.spaced("50 millis"),
    }),
    Effect.timeout("2 minutes"),
    Effect.flatMap(Effect.fromNullishOr)
  );
};

describe.runIf(live)("the smolvm runtime on a host, live", () => {
  it.live(
    "a stopped builder publishes /root and /workspace in a pack that boots after the builder is deleted",
    () =>
      Effect.gen(function* () {
        const { state, runtime, operations } = yield* onHost;
        const held = new Map<string, Handle>();
        const kept = new Map<string, Handle>();
        let sequence = 0;

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const [name, handle] of kept) {
              yield* Effect.ignore(
                runtime.deleteCopy({
                  name,
                  instance: instanceOf(name),
                  handle,
                })
              );
            }

            for (const [name, handle] of held) {
              yield* Effect.ignore(
                runtime.delete({ name, instance: instanceOf(name), handle })
              );
            }
          })
        );

        const others = () =>
          [...held].map(([name, handle]) => refOf(name, handle));

        const step = (name: string, body: Operation["step"]) =>
          Effect.gen(function* () {
            sequence += 1;

            const id = `${name}-${sequence}`;

            const resource =
              body._tag === "publish" || body._tag === "deleteCopy"
                ? "copy"
                : "machine";

            yield* operations.run({
              id,
              boot: operations.boot,
              scope: { resource, name },
              sequence,
              step: body,
            });

            const report: Report = yield* operations
              .wait(id)
              .pipe(
                Effect.repeat({ until: ({ status }) => status !== "running" }),
                Effect.timeout(Duration.minutes(15))
              );

            expect(
              report.status,
              `${body._tag} ${name}: ${report.error?.message ?? ""}`
            ).toBe("done");

            return report;
          }).pipe(Effect.orDie);

        const target = (name: string): Target => {
          const handle = held.get(name);

          if (handle === undefined) {
            throw new Error(`machine ${name} was never made`);
          }

          return { name, instance: instanceOf(name), handle };
        };

        const shell = (name: string, script: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const execution = yield* runtime.exec(target(name), {
                argv: ["sh", "-c", script],
                input: Stream.empty,
              });

              const output = yield* Stream.mkString(
                Stream.decodeText(execution.output)
              );

              expect(
                yield* execution.exitCode,
                `${name}: sh -c ${script}: ${output}`
              ).toBe(0);

              return output;
            })
          ).pipe(Effect.orDie);

        const stateOf = (name: string) =>
          Effect.map(
            Effect.orDie(runtime.observe([target(name)])),
            (observed) => stateIn(observed, { name })
          );

        const made = (
          name: string,
          source: Extract<Operation["step"], { _tag: "make" }>["source"],
          sizes = sized
        ) =>
          Effect.gen(function* () {
            const report = yield* step(name, {
              _tag: "make",
              machine: refOf(name, undefined, sizes),
              source,
              ...(source._tag === "base" ? { builder: {} } : {}),
              machines: others(),
            });

            const handle = yield* Effect.orDie(
              Effect.fromNullishOr(report.outcome.handle)
            );

            held.set(name, handle);

            if (source._tag !== "base" && report.outcome.prepared !== true) {
              yield* step(name, {
                _tag: "start",
                wake: true,
                machine: refOf(name, handle, sizes),
                machines: others(),
              });
            }

            expect(yield* stateOf(name)).toBe("running");
          });

        const removed = (name: string) =>
          Effect.gen(function* () {
            yield* step(name, {
              _tag: "remove",
              machine: refOf(name, held.get(name)),
            });
            expect(
              yield* Effect.orDie(runtime.find(target(name)))
            ).toBeUndefined();
            held.delete(name);
          });

        const holdsMarkers = (name: string) =>
          Effect.map(shell(name, `cat ${markers}`), (output) => {
            expect(output, `${name} holds its source's files`).toBe(
              "root-marker\nworkspace-marker\n"
            );
          });

        const grown = grownSizes;

        yield* made("builder", {
          _tag: "base",
          base: "ubuntu",
          binding: operations.baseSources["ubuntu"] ?? "",
        });
        yield* shell(
          "builder",
          "echo root-marker > /root/marker && mkdir -p /workspace && echo workspace-marker > /workspace/marker && sync"
        );

        yield* step("builder", {
          _tag: "resize",
          machine: refOf("builder", held.get("builder")),
          to: grown,
        });

        const sizes = yield* Effect.orDie(runtime.sizes(target("builder")));

        expect(sizes.memoryMiB, "the grown RAM").toBe(grown.memoryMiB);
        expect(yield* stateOf("builder"), "the resize stopped it").toBe(
          "stopped"
        );

        yield* step("builder", {
          _tag: "start",
          wake: true,
          machine: refOf("builder", held.get("builder"), grown),
          machines: others(),
        });
        yield* holdsMarkers("builder");

        yield* step("builder", {
          _tag: "stop",
          machine: refOf("builder", held.get("builder"), grown),
        });
        expect(yield* stateOf("builder")).toBe("stopped");

        const packing = yield* Effect.forkChild(
          runtime.publish(target("builder"), refOf("cut"))
        );

        const helper = yield* exportHelper(state);
        expect(packing.pollUnsafe()).toBeUndefined();
        expect(yield* Smolvm.processEnded(helper)).toBe(false);
        yield* Fiber.interrupt(packing);
        yield* Smolvm.processEnded(helper).pipe(
          Effect.repeat({
            until: (gone) => gone,
            schedule: Schedule.spaced("100 millis"),
          }),
          Effect.timeout("30 seconds")
        );

        const build = "build";

        const report = yield* step(build, {
          _tag: "publish",
          machine: refOf("builder", held.get("builder"), grown),
          copy: refOf(build, undefined, grown),
        });

        const handle = yield* Effect.orDie(
          Effect.fromNullishOr(report.outcome.handle)
        );

        kept.set(build, handle);
        expect(yield* stateOf("builder")).toBe("stopped");
        yield* removed("builder");
        const copy = refOf(build, handle, grown);
        yield* made("working", { _tag: "copy", copy }, grown);
        yield* holdsMarkers("working");
        yield* removed("working");
        yield* step(build, { _tag: "deleteCopy", copy });
        kept.delete(build);
      }).pipe(Effect.scoped),
    { timeout: 60 * 60 * 1000 }
  );
});
