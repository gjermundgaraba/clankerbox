import { createHash } from "node:crypto";
import path from "node:path";
import { Duplex } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import type { Step } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { layer } from "@effect/vitest";
import * as SDK from "@gjermundgaraba/clankerbox-sdk";
import {
  endTimeout,
  Internal,
  Missing,
  readTimeout,
  version,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Sizes } from "@gjermundgaraba/clankerbox-sdk";
import {
  chmod,
  exists,
  mkdir,
  remove,
  read,
  readBytes,
  stat,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Function,
  Logger,
  Path,
  Queue,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vite-plus/test";

import { Handle } from "../src/runtime.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import {
  runner,
  ref,
  copyRef,
  keptByRuntime,
  publishing,
  stored,
  ofBuild,
  makes,
  delivery,
  deliver,
  ended,
  finished,
  stillRunning,
  counted,
  capturing,
  errorOf,
  locked,
} from "./operations-kit.ts";
import type { Runner } from "./operations-kit.ts";
import { initialSizes, grownSizes } from "./sizes.ts";
import { pause } from "./support.ts";

const rootOf = (host: Runner, file: string) =>
  path.join(host.fake.machines.get("dev")?.root ?? "", file);

const refusedUpgrade = new Internal({ message: "client declined upgrade" });

const refusedSession = (host: Runner, machine = ref("dev")) =>
  Effect.flip(host.operations.session(machine, Effect.fail(refusedUpgrade)));

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a make whose provider answer was dropped answers the machine it finds by instance, and makes no second one",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ as: "fixed" });

        yield* host.fake.faults.dropAnswer("make");

        const report = yield* finished(host, makes("dev"));

        expect([report.status, report.outcome.handle]).toStrictEqual([
          "done",
          host.fake.machines.get("dev")?.handle,
        ]);
        expect([
          host.fake.machines.size,
          counted(host.fake.calls, "create dev"),
          counted(host.fake.calls, "lost the answer of make"),
        ]).toStrictEqual([1, 1, 1]);
      })
  );

  it.effect(
    "a remove with no handle finds the machine by its instance and deletes it, and one that finds none is done touching nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));

        const other = yield* finished(
          host,
          {
            _tag: "remove",
            machine: { name: "dev", instance: "an-earlier-one" },
          },
          2
        );

        const kept = host.fake.machines.has("dev");

        const removed = yield* finished(
          host,
          {
            _tag: "remove",
            machine: { name: "dev", instance: "dev-instance" },
          },
          3
        );

        expect([other.status, kept, removed.status]).toStrictEqual([
          "done",
          true,
          "done",
        ]);
        expect(host.fake.machines.has("dev")).toBe(false);
        expect(counted(host.fake.calls, "delete dev")).toBe(1);
      })
  );

  it.effect(
    "removing a builder never deletes a save, even when the caller lost its handle",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ as: "fixed" });
        const made = yield* finished(host, makes("dev"));

        const handle = yield* Effect.orDie(
          Effect.fromNullishOr(made.outcome.handle)
        );

        const dev = ref("dev", { handle });

        yield* finished(host, { _tag: "stop", machine: dev }, 2);

        const published = (name: string) =>
          Effect.flatMap(
            finished(host, {
              _tag: "publish",
              machine: dev,
              copy: copyRef(name),
            }),
            (report) =>
              Effect.orDie(Effect.fromNullishOr(report.outcome.handle))
          );

        yield* published("kept");
        yield* published("lost");

        const removed = yield* finished(
          host,
          { _tag: "remove", machine: dev },
          3
        );

        expect(yield* stored(host, "lost")).toBe(true);
        yield* finished(host, { _tag: "deleteCopy", copy: copyRef("lost") }, 2);
        expect(removed.status).toBe("done");
        expect(host.fake.machines.has("dev")).toBe(false);
        expect([
          yield* stored(host, "kept"),
          yield* stored(host, "lost"),
        ]).toStrictEqual([true, false]);
      })
  );

  it.effect("the same ID returns the same report, and runs once", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const { release, entered } = host.fake.holdNext("create");
      const operation = delivery(makes("dev"));

      const first = yield* deliver(host, operation);

      yield* entered;

      const again = yield* deliver(host, operation);

      yield* release;

      const done = yield* ended(host, operation.id);
      const late = yield* deliver(host, operation);

      expect(again).toStrictEqual(first);
      expect(first.status).toBe("running");
      expect(done.status).toBe("done");
      expect(late).toStrictEqual(done);
      expect(counted(host.fake.calls, "create dev")).toBe(1);
    })
  );

  it.effect(
    "a lower or equal sequence in a scope is Conflict and runs nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, { _tag: "remove", machine: ref("dev") }, 5);

        const calls = [...host.fake.calls];

        const equal = yield* Effect.flip(
          deliver(host, delivery({ _tag: "remove", machine: ref("dev") }, 5))
        );

        const lower = yield* Effect.flip(
          deliver(host, delivery({ _tag: "remove", machine: ref("dev") }, 4))
        );

        expect([equal._tag, lower._tag]).toStrictEqual([
          "Conflict",
          "Conflict",
        ]);
        expect(equal.message).toContain("this host has seen 5");
        expect(host.fake.calls).toStrictEqual(calls);
      })
  );

  it.effect("a sequence counts in its scope, not across scopes", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      yield* finished(host, { _tag: "remove", machine: ref("dev") }, 5);

      const other = yield* finished(
        host,
        { _tag: "remove", machine: ref("other") },
        1
      );

      expect(other.status).toBe("done");
    })
  );

  it.effect(
    "startup runs once if argv wins delivery, never if input loss wins, even after collection",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();
        yield* finished(host, makes("dev"));

        const hook = {
          _tag: "startup",
          machine: ref("dev"),
          hook: "initialize",
        } as const;

        const refusal = { ...hook, command: "inputsLost" } as const;

        const original = {
          ...hook,
          command: {
            argv: [
              "/bin/sh",
              "-c",
              'echo "$TOKEN" >>"$CLANKERBOX_ROOT/runs"; exit 23',
            ],
            env: { TOKEN: "original" },
            timeoutSeconds: 10,
          },
        } as const;

        const lost = delivery(refusal, 2);
        const late = { ...lost, step: original };
        yield* deliver(host, lost);
        const failed = yield* ended(host, lost.id);

        expect(failed.error).toMatchObject({
          _tag: "ScriptFailed",
          script: "initialize",
          reason: { _tag: "inputsLost" },
        });
        expect(yield* deliver(host, late)).toStrictEqual(failed);
        yield* host.operations.collect(lost.id);
        expect((yield* Effect.flip(deliver(host, late)))._tag).toBe("Conflict");
        expect(yield* exists(rootOf(host, "runs"))).toBe(false);

        const retry = delivery(original, 3);
        const { entered, release } = host.fake.holdNext("exec");
        yield* deliver(host, retry);
        yield* entered;
        expect((yield* deliver(host, { ...retry, step: refusal })).status).toBe(
          "running"
        );
        yield* release;

        expect((yield* ended(host, retry.id)).error).toMatchObject({
          _tag: "ScriptFailed",
          script: "initialize",
          reason: { _tag: "exit", status: 23 },
        });
        expect(yield* read(rootOf(host, "runs"))).toBe("original\n");
      })
  );

  it.effect(
    "a higher sequence cuts short what runs, and runs only after it ended",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));

        const { release, entered } = host.fake.holdNext("stop", {
          runsOn: true,
        });

        const stopping = delivery({ _tag: "stop", machine: ref("dev") }, 2);

        const removing = delivery({ _tag: "remove", machine: ref("dev") }, 3);

        yield* deliver(host, stopping);
        yield* entered;
        yield* deliver(host, removing);
        yield* pause;

        expect(host.fake.calls).not.toContain("delete dev");
        expect(yield* stillRunning(host, stopping.id)).toBe(true);

        yield* release;

        const removed = yield* ended(host, removing.id);

        expect(removed.status).toBe("done");
        expect(
          host.fake.calls.filter((call) => /^(?:stop|delete) /u.test(call))
        ).toStrictEqual(["stop dev", "delete dev"]);
      })
  );

  it.effect(
    "a third step waits for the first when the second, cut short, never began, and forgets the second",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));

        const { release, entered } = host.fake.holdNext("stop", {
          runsOn: true,
        });

        const stop: Step = {
          _tag: "stop",
          machine: ref("dev"),
        };

        yield* deliver(host, delivery(stop, 2));
        yield* entered;

        const second = delivery({ _tag: "remove", machine: ref("dev") }, 3);

        const third = delivery({ _tag: "remove", machine: ref("dev") }, 4);

        yield* deliver(host, second);
        yield* pause;
        yield* deliver(host, third);
        yield* pause;

        expect(counted(host.fake.calls, "delete dev")).toBe(0);

        yield* release;

        expect((yield* ended(host, third.id)).status).toBe("done");
        expect((yield* host.operations.wait(second.id)).status).toBe("absent");
        expect(counted(host.fake.calls, "delete dev")).toBe(1);
      })
  );

  it.effect("wait answers as soon as the step ends", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const { release, entered } = host.fake.holdNext("create");
      const operation = delivery(makes("dev"));

      yield* deliver(host, operation);
      yield* entered;

      const waiting = yield* Effect.forkChild(
        host.operations.wait(operation.id)
      );

      yield* release;

      expect((yield* Fiber.join(waiting)).status).toBe("done");
    })
  );

  it.effect(
    "cancel turns the report cancelled only once the step has ended, so its lease holds until the VM is where the step took it",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ as: "smolvm" });

        yield* finished(host, makes("dev"));

        const { release, entered } = host.fake.holdNext("stop", {
          runsOn: true,
        });

        const stopping = delivery({ _tag: "stop", machine: ref("dev") }, 2);

        yield* deliver(host, stopping);
        yield* entered;
        yield* host.operations.cancel(stopping.id);
        yield* pause;

        expect(yield* stillRunning(host, stopping.id)).toBe(true);

        yield* release;

        expect((yield* ended(host, stopping.id)).status).toBe("cancelled");
      })
  );

  it.effect("a cancel straight after the delivery still ends the report", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const operation = delivery(makes("dev"));

      host.fake.holdNext("create");

      yield* deliver(host, operation);
      yield* host.operations.cancel(operation.id);

      expect((yield* ended(host, operation.id)).status).toBe("cancelled");
    })
  );

  it.effect("cancelling what ended, or was never held, changes nothing", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const operation = delivery(makes("dev"));

      yield* deliver(host, operation);

      const done = yield* ended(host, operation.id);

      yield* host.operations.cancel(operation.id);
      yield* host.operations.cancel("never-sent");
      yield* pause;

      expect(yield* host.operations.wait(operation.id)).toStrictEqual(done);
    })
  );

  it.effect("collect forgets only what has ended", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const { release, entered } = host.fake.holdNext("create");
      const operation = delivery(makes("dev"));

      yield* deliver(host, operation);
      yield* entered;
      yield* host.operations.collect(operation.id);

      expect(yield* stillRunning(host, operation.id)).toBe(true);

      yield* release;
      yield* ended(host, operation.id);
      yield* host.operations.collect(operation.id);

      expect((yield* host.operations.wait(operation.id)).status).toBe("absent");
    })
  );

  it.effect(
    "an operation meant for another boot is refused and runs nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();
        const operation = delivery(makes("dev"));

        const refused = yield* Effect.flip(
          host.operations.run({ ...operation, boot: "an earlier process" })
        );

        expect(refused._tag).toBe("Conflict");
        expect((yield* host.operations.wait(operation.id)).status).toBe(
          "absent"
        );
        expect(host.fake.calls).not.toContain("create dev");
      })
  );

  it.effect(
    "a report never collected is forgotten once a later step on its machine is accepted",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();
        const make = delivery(makes("one"));

        yield* deliver(host, make);
        yield* ended(host, make.id);
        yield* finished(
          host,
          {
            _tag: "remove",
            machine: { name: "one", instance: "one-instance" },
          },
          2
        );

        expect((yield* host.operations.wait(make.id)).status).toBe("absent");
      })
  );

  it.effect("a failed step retains no private inputs before collection", () =>
    Effect.gen(function* () {
      setFlagsFromString("--expose-gc");

      const host = yield* runner();

      const { id, builder, env } = yield* Effect.suspend(() => {
        const held = {
          build: { script: "exit 1\n" },
          env: { TOKEN: "private" },
        };

        const operation = delivery(makes("dev", { builder: held }));

        return Effect.as(deliver(host, operation), {
          id: operation.id,
          builder: new WeakRef(held),
          env: new WeakRef(held.env),
        });
      });

      expect((yield* ended(host, id)).status).toBe("failed");

      yield* pause;
      runInNewContext("gc()");
      yield* pause;

      expect(builder.deref()).toBeUndefined();
      expect(env.deref()).toBeUndefined();
    })
  );

  it.effect("an unknown ID is absent, under this process's boot", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const other = yield* runner();

      expect(yield* host.operations.wait("never-sent")).toStrictEqual({
        id: "never-sent",
        boot: host.operations.boot,
        status: "absent",
        outcome: {},
      });
      expect(other.operations.boot).not.toBe(host.operations.boot);
    })
  );

  it.effect(
    "a fake runtime made again over the same directory holds the copies the last one made, as a runtime keeps them on disk, so a host restarted over it creates from one",
    () =>
      Effect.gen(function* () {
        const before = yield* runner();

        yield* finished(before, makes("dev"));
        yield* finished(before, { _tag: "stop", machine: ref("dev") }, 2);

        const published = yield* finished(before, publishing);

        const host = yield* runner({
          fake: fakeRuntime({ dir: before.dir, as: "smolvm" }),
        });

        const created = yield* finished(
          host,
          makes("web", {
            source: {
              _tag: "copy",
              copy: {
                ...copyRef("build"),
                ...(published.outcome.handle === undefined
                  ? {}
                  : { handle: published.outcome.handle }),
              },
            },
          })
        );

        expect([published.status, errorOf(created)]).toStrictEqual([
          "done",
          ["done", undefined],
        ]);
      })
  );

  it.effect(
    "a stale operator base binding refuses a make before admission",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        const refused = yield* finished(
          host,
          makes("web", {
            source: { _tag: "base", base: "ubuntu", binding: "stale" },
          })
        );

        expect(refused.error?._tag).toBe("NotOffered");
        expect(host.fake.calls).toStrictEqual([]);
      })
  );

  it.effect("admission counts the machine it admits", () =>
    Effect.gen(function* () {
      const host = yield* runner({ ramBudgetMib: 1024 });

      const report = yield* finished(
        host,
        makes("dev", { machine: { memoryMiB: 2048 } })
      );

      expect(errorOf(report)).toStrictEqual(["failed", "Capacity"]);
      expect(report.error?.message).toContain("createMachine dev needs");
      expect(host.fake.calls).not.toContain("create dev");
    })
  );

  it.effect("admission counts the machines given that run", () =>
    Effect.gen(function* () {
      const host = yield* runner({ ramBudgetMib: 2048 });

      yield* finished(host, makes("one"));

      const room = yield* finished(
        host,
        makes("two", { machines: [ref("one")] })
      );

      const none = yield* finished(
        host,
        makes("three", { machines: [ref("one"), ref("two")] })
      );

      expect(room.status).toBe("done");
      expect(errorOf(none)).toStrictEqual(["failed", "Capacity"]);
    })
  );

  it.effect(
    "admission counts machines still booting, which no row holds yet, and capacity shows them",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ ramBudgetMib: 1024 });
        const { entered, release } = host.fake.holdNext("create");
        const booting = delivery(makes("one"));

        yield* deliver(host, booting);
        yield* entered;

        const refused = yield* finished(host, makes("two"));
        const reading = yield* host.operations.capacity([]);

        yield* release;
        yield* ended(host, booting.id);

        const after = yield* host.operations.capacity([]);

        expect(errorOf(refused)).toStrictEqual(["failed", "Capacity"]);
        expect(reading).toContainEqual({
          resource: "memoryMiB",
          limit: 1024,
          used: 1024,
        });
        expect(after).toContainEqual({
          resource: "memoryMiB",
          limit: 1024,
          used: 0,
        });
        expect(
          host.fake.activations[1]?.machines.find(
            ({ machine }) => machine.name === "one"
          )?._tag
        ).toBe("booting");
      })
  );

  it.effect(
    "a start reserves RAM for stopped machines but not those already running",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ ramBudgetMib: 1024 });

        const dev = ref("dev");
        const other = ref("other");

        yield* finished(host, makes("dev"));
        yield* finished(host, { _tag: "stop", machine: dev }, 2);
        yield* finished(host, makes("other"));

        const [refused, started] = yield* Effect.all([
          finished(
            host,
            {
              _tag: "start",
              wake: true,
              machine: dev,
              machines: [other],
            },
            3
          ),
          finished(
            host,
            {
              _tag: "start",
              wake: true,
              machine: other,
              machines: [dev],
            },
            2
          ),
        ]);

        host.fake.resizedTo("dev", { cpu: dev.cpu, diskGiB: dev.diskGiB });

        const unread = yield* finished(
          host,
          {
            _tag: "start",
            wake: true,
            machine: dev,
            machines: [other],
          },
          4
        );

        expect(errorOf(unread)).toStrictEqual(["failed", "Internal"]);
        expect(errorOf(refused)).toStrictEqual(["failed", "Capacity"]);
        expect(host.fake.machines.get("dev")?.state).toBe("stopped");
        expect(started.status).toBe("done");
        expect(host.fake.activations.map(({ action }) => action)).toStrictEqual(
          ["createMachine", "createMachine", "startMachine"]
        );
      })
  );

  it.effect(
    "verifying a running machine never wakes it if it stops after the host reads it",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();
        const machine = ref("dev");

        yield* finished(host, makes("dev"));
        const sizes = host.fake.holdNext("sizes");

        const verifying = yield* Effect.forkChild(
          finished(
            host,
            { _tag: "start", wake: false, machine, machines: [] },
            2
          )
        );

        yield* sizes.entered;
        yield* host.fake.faults.drift(machine.instance);
        yield* sizes.release;

        expect((yield* Fiber.join(verifying)).status).toBe("failed");
        expect(host.fake.machines.get("dev")?.state).toBe("stopped");
      })
  );

  it.effect(
    "a session waits for stop and refuses a stopped or missing machine before upgrade",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();
        const dev = ref("dev");

        yield* finished(host, makes("dev"));

        host.fake.calls.length = 0;
        const { entered, release } = host.fake.holdNext("stop");

        yield* deliver(host, delivery({ _tag: "stop", machine: dev }, 2));
        yield* entered;

        const running = yield* Effect.forkChild(refusedSession(host));

        yield* pause;

        const early = running.pollUnsafe();

        yield* release;

        const error = yield* Fiber.join(running);

        expect(early).toBeUndefined();
        expect(error).toBeInstanceOf(WrongState);
        expect(error).toMatchObject({ machine: "dev", state: "stopped" });
        expect(yield* refusedSession(host, ref("other"))).toBeInstanceOf(
          Missing
        );
        expect(host.fake.calls).not.toContain("exec dev");
        expect(host.fake.calls).not.toContain("exec other");
      })
  );

  it.effect(
    "publication refuses a running builder and says it left nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));

        const report = yield* finished(host, publishing);

        expect(errorOf(report)).toStrictEqual(["failed", "WrongState"]);
        expect(host.fake.calls).not.toContain("publish build");
        expect(host.fake.calls).not.toContain("deleteCopy build");
        expect(report.outcome.cleared).toBe(true);
      })
  );

  it.effect("a publication that fails clears what it left", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      yield* finished(host, makes("dev"));
      yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);
      host.fake.failNext("publish", new Internal({ message: "no disk" }));

      const report = yield* finished(host, publishing);

      expect(errorOf(report)).toStrictEqual(["failed", "Internal"]);
      expect(host.fake.calls).toContain("deleteCopy build");
      expect(report.outcome.cleared).toBe(true);
    })
  );

  it.effect("a publication whose clearing fails doesn't say it cleared", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      yield* finished(host, makes("dev"));
      yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);
      host.fake.failNext("publish", new Internal({ message: "no disk" }));
      host.fake.failNext("deleteCopy", new Internal({ message: "EBUSY" }));

      const report = yield* finished(host, publishing);

      expect(errorOf(report)).toStrictEqual(["failed", "Internal"]);
      expect(report.outcome.cleared).toBeUndefined();
    })
  );

  it.effect(
    "a publication that ends done keeps its copy and leaves nothing to clear",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);

        const report = yield* finished(host, publishing);

        expect(report.status).toBe("done");
        expect(report.outcome.cleared).toBeUndefined();
        expect(host.fake.calls).not.toContain("deleteCopy build");
        expect(yield* stored(host, "build")).toBe(true);
      })
  );

  it.effect(
    "a publication cut short after it copied ends cancelled, deletes its copy, and says it cleared",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);

        const { entered, release } = host.fake.holdNext("publish", {
          runsOn: true,
        });

        const operation = delivery(publishing);

        yield* deliver(host, operation);
        yield* entered;
        yield* host.operations.cancel(operation.id);
        yield* release;

        const report = yield* ended(host, operation.id);

        expect(report.status).toBe("cancelled");
        expect(report.outcome.cleared).toBe(true);
        expect(ofBuild(host)).toStrictEqual([
          "publish build",
          "deleteCopy build",
        ]);
        expect(yield* stored(host, "build")).toBe(false);
      })
  );

  it.effect(
    "a host that stops during a publication deletes what the publication copied before it has stopped",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const host = yield* runner().pipe(Scope.provide(scope));

        yield* finished(host, makes("dev"));
        yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);

        const { entered, release } = host.fake.holdNext("publish", {
          runsOn: true,
        });

        const deleting = host.fake.holdNext("deleteCopy");

        yield* deliver(host, delivery(publishing));
        yield* entered;

        const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void));

        yield* release;
        yield* deleting.entered;
        yield* pause;

        const stoppedFirst = stopping.pollUnsafe() !== undefined;

        yield* deleting.release;
        yield* Fiber.join(stopping);

        expect(stoppedFirst).toBe(false);
        expect(ofBuild(host)).toStrictEqual([
          "publish build",
          "deleteCopy build",
        ]);
      })
  );

  it.effect(
    "a partial read after a failed resize cannot confirm the disk or release the RAM reservation",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ as: "tart" });
        const machine = ref("dev");
        yield* finished(host, makes("dev"));
        host.fake.resizedTo("dev", {
          cpu: machine.cpu,
          memoryMiB: machine.memoryMiB,
        });
        host.fake.giveOnlyRamThenFailNextResize(
          new Internal({ message: "only RAM grew" })
        );

        const report = yield* finished(
          host,
          {
            _tag: "resize",
            machine,
            to: initialSizes,
          },
          2
        );

        expect(report.status).toBe("failed");
        expect(report.outcome).toMatchObject({
          stoppedForResize: true,
          sizes: {
            cpu: machine.cpu,
            memoryMiB: machine.memoryMiB,
            diskGiB: machine.diskGiB,
          },
          reservedMiB: initialSizes.memoryMiB,
        });
      })
  );

  it.effect("a resize that fails part way keeps the sizes it gave", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      yield* finished(host, makes("dev"));
      yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);
      host.fake.giveOnlyRamThenFailNextResize(
        new Internal({ message: "the disk didn't grow" })
      );

      const report = yield* finished(
        host,
        {
          _tag: "resize",
          machine: ref("dev"),
          to: initialSizes,
        },
        3
      );

      expect(errorOf(report)).toStrictEqual(["failed", "Internal"]);
      expect(report.outcome.sizes).toStrictEqual({
        cpu: 1,
        memoryMiB: 4096,
        diskGiB: 10,
      });
    })
  );

  it.effect(
    "a failed resize with no read-back keeps the last sizes but charges the requested RAM",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);

        const unreadable = new Internal({ message: "no answer" });

        const resize = Effect.fnUntraced(function* (
          sequence: number,
          to: Sizes
        ) {
          const step = host.fake.holdNext("resize");

          const resizing = yield* Effect.forkChild(
            finished(
              host,
              { _tag: "resize", machine: ref("dev"), to },
              sequence
            )
          );

          yield* step.entered;
          host.fake.failNext("sizes", unreadable);
          yield* step.release;

          return yield* Fiber.join(resizing);
        });

        const given = yield* resize(3, initialSizes);
        host.fake.giveOnlyRamThenFailNextResize(
          new Internal({ message: "only RAM grew" })
        );
        const refused = yield* resize(4, grownSizes);

        expect(given.outcome.sizes).toStrictEqual(initialSizes);
        expect(refused.status).toBe("failed");
        expect(refused.outcome.sizes).toStrictEqual(initialSizes);
        expect(refused.outcome.reservedMiB).toBe(grownSizes.memoryMiB);
      })
  );

  it.effect(
    "a refused resize leaves the machine running and its opening session free to upgrade",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();
        const dev = ref("dev", grownSizes);

        yield* finished(host, makes("dev", { machine: grownSizes }));
        const held = host.fake.holdNext("exec");

        const opening = yield* Effect.forkChild(refusedSession(host, dev));

        yield* held.entered;

        const resizing = (to: Sizes, sequence: number, machine = dev) =>
          finished(host, { _tag: "resize", machine, to }, sequence);

        const smaller = yield* resizing(initialSizes, 2);

        const stale = yield* resizing(
          initialSizes,
          3,
          ref("dev", initialSizes)
        );

        host.fake.resizedTo("dev", {
          cpu: grownSizes.cpu,
          memoryMiB: grownSizes.memoryMiB,
        });
        const incomplete = yield* resizing(grownSizes, 4);
        expect(incomplete.error?._tag).toBe("Internal");

        yield* held.release;
        expect(yield* Fiber.join(opening)).toBe(refusedUpgrade);
        expect(stale.error?._tag).toBe("Unsizable");
        const gone = yield* resizing(initialSizes, 1, ref("gone"));

        expect(smaller.error?._tag).toBe("Unsizable");
        expect(smaller.error?.message).toContain("8G");
        expect(gone.error?._tag).toBe("Missing");
        expect(host.fake.machines.get("dev")?.state).toBe("running");
      })
  );

  it.effect("a resize of a machine the runtime couldn't read is refused", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      yield* finished(host, makes("dev"));
      host.fake.failNextObserve(new Internal({ message: "unread" }));

      const report = yield* finished(
        host,
        {
          _tag: "resize",
          machine: ref("dev"),
          to: initialSizes,
        },
        2
      );

      expect(errorOf(report)).toStrictEqual(["failed", "Internal"]);
      expect(host.fake.calls).not.toContain("resize dev");
    })
  );

  it.effect(
    "a failed build reports its launcher status and handle for undo",
    () => {
      const logged: string[] = [];

      return Effect.gen(function* () {
        const host = yield* runner();

        const report = yield* finished(
          host,
          makes("dev", {
            builder: {
              build: { script: 'echo "$TOKEN"; echo body-marker >&2; exit 3' },
              env: { TOKEN: "input-marker" },
            },
          })
        );

        expect(report.status).toBe("failed");
        expect(report.error).toMatchObject({
          _tag: "ScriptFailed",
          script: "build",
          reason: { _tag: "exit", status: 3 },
        });
        expect(report.outcome.buildStep).toBe("build");
        expect(report.outcome.prepared).toBeUndefined();
        expect(JSON.stringify([report, logged])).not.toContain("-marker");
        expect(host.fake.machines.has("dev")).toBe(true);
        expect(report.outcome.handle).toBe(
          host.fake.machines.get("dev")?.handle
        );
        expect(host.fake.calls).not.toContain("delete dev");
      }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
    }
  );

  it.effect(
    "a builder that dies reports Internal without logging provider output",
    () => {
      const logged: string[] = [];

      return Effect.gen(function* () {
        const host = yield* runner();

        host.fake.dieNext("create", "the runtime blew up");

        const report = yield* finished(host, makes("dev"));

        expect(errorOf(report)).toStrictEqual(["failed", "Internal"]);
        expect(report.error?.message).not.toContain("blew up");
        expect(logged.join("\n")).not.toContain("blew up");
      }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
    }
  );

  it.effect("a step that dies while it is cut short reports that it died", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      yield* finished(host, makes("dev"));
      yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);

      const { entered, release } = host.fake.holdNext("publish", {
        runsOn: true,
      });

      host.fake.dieNext("deleteCopy", "the cleanup blew up");

      const operation = delivery(publishing);

      yield* deliver(host, operation);
      yield* entered;

      const cancelling = yield* Effect.forkChild(
        host.operations.cancel(operation.id)
      );

      yield* release;
      yield* Fiber.join(cancelling);

      expect(errorOf(yield* ended(host, operation.id))).toStrictEqual([
        "failed",
        "Internal",
      ]);
    })
  );

  it.effect("a read that dies answers Internal", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      keptByRuntime(host, "dev");
      host.fake.dieNextObserve();

      const error = yield* Effect.flip(host.operations.read([ref("dev")]));

      expect(error._tag).toBe("Internal");
    })
  );
});

const starting: Step = {
  _tag: "start",
  wake: true,
  machine: ref("dev"),
  machines: [],
};

const guestHook = (host: Runner, hook: string, body: string, machine = "dev") =>
  Effect.gen(function* () {
    const file = path.join(
      host.fake.root(machine) ?? "",
      "etc/clankerbox",
      hook
    );

    yield* mkdir(path.dirname(file));
    yield* write(file, `#!/bin/sh\nset -eu\n${body}\n`);
    yield* chmod(file, 0o755);
  });

const leftIn = (host: Runner) => path.join(host.dir, "left");

const leaveHooks = (host: Runner) =>
  Effect.forEach(
    ["stop", "delete"],
    (hook) => guestHook(host, hook, `echo ${hook} >>"${leftIn(host)}"`),
    { discard: true }
  );

const identified = (host: Runner, instance = "dev-instance") =>
  Effect.gen(function* () {
    const file = rootOf(host, "var/lib/clankerbox/instance");

    yield* mkdir(path.dirname(file));
    yield* write(file, `${instance}\n`);
  });

const hooksRun = (host: Runner) =>
  Effect.map(
    Effect.orElseSucceed(read(leftIn(host)), () => ""),
    (text) => text.split("\n").filter((line) => line !== "")
  );

const stateOf = (host: Runner) =>
  host.fake.machines.get("dev")?.state ?? "missing";

type LeavingStep = Extract<Step, { readonly _tag: "stop" | "remove" }>;

const stopping: LeavingStep = { _tag: "stop", machine: ref("dev") };

const removing: LeavingStep = {
  _tag: "remove",
  machine: { name: "dev", instance: "dev-instance" },
};

const leavings = [
  { step: "stop", sent: stopping, hook: "stop", ends: "stopped" },
  { step: "remove", sent: removing, hook: "delete", ends: "missing" },
] as const;

const guestBuild = (build: string) =>
  [
    "#!/bin/bash",
    "set -o pipefail",
    '"$CLANKERBOX_ROOT/var/lib/clankerbox/native" "$@" | {',
    "  read -r tag nonce old id instance || exit 1",
    `  echo "$tag $nonce ${build} $id $instance"`,
    "  cat",
    "}",
    "",
  ].join("\n");

const priorVersion = "0.48.0";
const older = guestBuild(priorVersion);
const native = `${process.platform}-${process.arch}`;

const priorInstall = Effect.gen(function* () {
  const before = yield* runner();

  yield* finished(before, makes("dev"));
  yield* identified(before);

  const guest = rootOf(before, "var/lib/clankerbox/guest");
  const gate = rootOf(before, "var/lib/clankerbox/gate");
  yield* remove(gate);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.rename(guest, rootOf(before, "var/lib/clankerbox/native"));
  yield* write(guest, older);
  yield* chmod(guest, 0o700);

  const build = yield* Effect.acquireRelease(
    Effect.sync(() =>
      vi.spyOn(SDK, "version", "get").mockReturnValue(priorVersion)
    ),
    (spy) =>
      Effect.sync(() => {
        spy.mockRestore();
      })
  );

  return { before, guest, gate, build };
});

const updateHost = Effect.fnUntraced(function* ({
  before,
  guest,
  gate,
  build,
}: Effect.Success<typeof priorInstall>) {
  const file = path.join(before.dir, "release");
  const release = "0.49.0";
  const current = guestBuild(release);
  yield* write(file, current);
  yield* write(
    `${file}.sha256`,
    createHash("sha256").update(current).digest("hex")
  );

  build.mockReturnValue(release);

  const host = yield* runner({ fake: before.fake }).pipe(
    Effect.updateService(Path.Path, (paths) => ({
      ...paths,
      fromFileUrl: (url) =>
        path.basename(url.pathname) === native
          ? Effect.succeed(file)
          : paths.fromFileUrl(url),
    }))
  );

  return { host, guest, gate, current, file };
});

const oldGuest = Effect.flatMap(priorInstall, updateHost);

const notRunning = [
  { step: "remove", before: stopping, sent: removing, ends: "missing" },
  { step: "stop", before: stopping, sent: stopping, ends: "stopped" },
] as const;

const hooked = (
  host: Runner,
  step: LeavingStep | Extract<Step, { _tag: "resize" }>,
  timeoutSeconds = 30
): Step => ({
  ...step,
  hook: {
    argv: [
      rootOf(
        host,
        step._tag === "remove" ? "etc/clankerbox/delete" : "etc/clankerbox/stop"
      ),
    ],
    env: { TOKEN: "shutdown-value" },
    timeoutSeconds,
  },
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "start verifies the instance before setting the clock, without repeating reset",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({
          runtime: (runtime) => ({
            ...runtime,
            settle: Effect.succeed({
              argv: [
                "/bin/sh",
                "-c",
                'echo clock >>"$CLANKERBOX_ROOT/events"; test ! -e "$CLANKERBOX_ROOT/refuse"',
              ] as const,
            }),
          }),
        });

        const state = (file: string) =>
          rootOf(host, `var/lib/clankerbox/${file}`);

        yield* finished(host, makes("dev"));
        const events = rootOf(host, "events");
        const refuse = rootOf(host, "refuse");

        yield* guestHook(
          host,
          "new-identity",
          'echo reset >>"$CLANKERBOX_ROOT/events"'
        );

        yield* finished(host, stopping, 2);
        yield* identified(host, "sibling-instance");

        const start = yield* finished(host, starting, 3);

        expect(start.error).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "identity",
        });
        expect(yield* read(state("instance"))).toBe("sibling-instance\n");
        expect(yield* read(events)).toBe("clock\n");

        yield* identified(host);
        yield* write(refuse, "no");
        expect((yield* finished(host, starting, 4)).status).toBe("failed");

        yield* remove(refuse);
        expect((yield* finished(host, starting, 5)).status).toBe("done");

        yield* write(state("machine-id"), "sibling\n");

        expect(yield* refusedSession(host)).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "identity",
        });
        expect(yield* read(events)).toBe("clock\nclock\nclock\n");

        yield* remove(state("guest"));
        expect((yield* finished(host, starting, 6)).error).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "transport",
        });
        expect(yield* exists(state("guest"))).toBe(false);
        expect((yield* finished(host, hooked(host, removing), 7)).status).toBe(
          "done"
        );
      })
  );

  it.effect(
    "concurrent first sessions on an older guest upgrade before admission without interrupting a terminal",
    () =>
      Effect.gen(function* () {
        const prior = yield* priorInstall;
        const mux = rootOf(prior.before, "var/lib/clankerbox/clankermux");
        const previous = yield* stat(mux);

        const startup = (hook: "start" | "ready", ...args: string[]): Step => ({
          _tag: "startup",
          machine: ref("dev"),
          hook,
          command: { argv: [mux, ...args], timeoutSeconds: 10 },
        });

        const start = startup(
          "start",
          "create",
          "--label",
          "live",
          "--",
          "/bin/sh",
          "-ec",
          'read -r answer; test "$answer" = resumed'
        );

        expect((yield* finished(prior.before, start, 2)).status).toBe("done");

        const { host, guest, gate, current } = yield* updateHost(prior);
        const admission = refusedSession(host);

        expect(
          yield* Effect.all([admission, admission], { concurrency: 2 })
        ).toStrictEqual([refusedUpgrade, refusedUpgrade]);
        expect(yield* read(guest)).toBe(current);
        expect((yield* stat(mux)).ino).toStrictEqual(previous.ino);
        expect((yield* stat(gate)).mode & 0o7777).toBe(0o755);

        const checksum = path.join(
          import.meta.dirname,
          "../guests",
          `${native}-gate.sha256`
        );

        const hash = createHash("sha256").update(yield* readBytes(gate));
        expect(hash.digest("hex")).toBe((yield* read(checksum)).trim());

        const resume = startup(
          "ready",
          "send",
          "-s",
          "live",
          "--enter",
          "resumed",
          "--wait-exit"
        );

        expect((yield* finished(host, resume, 3)).status).toBe("done");

        yield* remove(gate);
        expect(yield* admission).toStrictEqual(refusedUpgrade);
        expect(yield* exists(gate)).toBe(false);
      })
  );

  it.effect(
    "a session refuses a different instance reached between inspection and install",
    () =>
      Effect.gen(function* () {
        const { host, guest } = yield* oldGuest;

        const redirected = [
          older,
          'if [ "$1" = --run ]; then echo sibling >"$CLANKERBOX_ROOT/var/lib/clankerbox/instance"; fi',
        ].join("\n");

        yield* write(guest, redirected);

        expect(yield* refusedSession(host)).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "identity",
        });
        expect(yield* read(guest)).toBe(redirected);
      })
  );

  it.effect(
    "no session crosses a stale, incompatible, cut or malformed handshake",
    () =>
      Effect.gen(function* () {
        const { host, guest } = yield* oldGuest;
        const opened = rootOf(host, "opened");

        const cases = [
          [`echo "CBX1 stale ${version} dev dev-instance"`, "not-ready"],
          ['echo "CBX1 $nonce 0.47.0 dev dev-instance"', "version"],
          ['echo "CBX1 $nonce 0.48.0-dev dev dev-instance"', "version"],
          ['echo "CBX1 $nonce 0.100.0 dev dev-instance"', "version"],
          ['echo "CBX1 $nonce 0.48.0 dev sibling"', "identity"],
          [`echo "CBX0 $nonce ${version} dev dev-instance"`, "version"],
          [`echo "CBX1 $nonce ${version} dev dev-instance extra"`, "not-ready"],
          ['printf "%0600d\\n" 0', "not-ready"],
          ['printf "CBX1 %s" "$nonce"; exit 0', "transport"],
        ] as const;

        let attempts = 0;

        for (const [answer, reason] of cases) {
          yield* write(
            guest,
            [
              "#!/bin/sh",
              'echo opened >>"$CLANKERBOX_ROOT/opened"',
              "read -r nonce",
              answer,
              'cat >"$CLANKERBOX_ROOT/leak"',
            ].join("\n")
          );

          yield* chmod(guest, 0o700);

          const refused = yield* refusedSession(host);

          expect(refused).toMatchObject({ _tag: "GuestUnavailable", reason });
          attempts += 1;
          expect(yield* read(opened)).toBe("opened\n".repeat(attempts));
          expect(
            yield* Effect.orElseSucceed(read(rootOf(host, "leak")), () => "")
          ).toBe("");
        }
      })
  );

  it.effect(
    "start verifies the older guest and retries a failed update even without hooks",
    () =>
      Effect.gen(function* () {
        const { host, guest, gate, current, file } = yield* oldGuest;
        yield* identified(host, "sibling-instance");
        expect((yield* finished(host, starting, 2)).error).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "identity",
        });

        expect(yield* read(guest)).toBe(older);

        yield* identified(host);
        yield* write(file, current.slice(0, -1));
        expect((yield* finished(host, starting, 3)).error).toMatchObject({
          _tag: "GuestUnavailable",
        });
        expect(yield* read(guest)).toBe(older);

        yield* write(file, current);
        yield* mkdir(gate);
        expect((yield* finished(host, starting, 4)).error).toMatchObject({
          _tag: "GuestUnavailable",
        });
        expect(yield* read(guest)).toBe(older);

        yield* remove(gate);
        expect((yield* finished(host, starting, 5)).status).toBe("done");
        expect(yield* read(guest)).toBe(current);
      })
  );

  for (const step of [
    stopping,
    removing,
    { _tag: "resize", machine: ref("dev"), to: initialSizes },
  ] as const) {
    it.effect(
      `a ${step._tag} waits for session cleanup before its hook even with a blocked client`,
      () =>
        Effect.gen(function* () {
          const host = yield* runner();

          yield* finished(host, makes("dev"));
          yield* identified(host);
          yield* leaveHooks(host);

          const guest = rootOf(host, "var/lib/clankerbox/guest");
          const fs = yield* FileSystem.FileSystem;
          yield* fs.rename(guest, `${guest}.real`);
          yield* write(
            guest,
            [
              "#!/bin/sh -e",
              "read -r nonce",
              `echo "CBX1 $nonce ${version} dev dev-instance"`,
              "dd bs=1 count=1 >/dev/null",
              "echo ready",
              "cat >/dev/null",
              "dd if=/dev/zero bs=65536 count=32",
              `echo cleaned >>"${leftIn(host)}"`,
            ].join("\n")
          );
          yield* chmod(guest, 0o700);

          const blocked = yield* Deferred.make<undefined>();

          const client = new Duplex({
            highWaterMark: 1,
            read: Function.constVoid,
            write() {
              Deferred.doneUnsafe(blocked, Effect.undefined);
            },
          });

          const session = yield* Effect.forkChild(
            Effect.flip(
              host.operations.session(
                ref("dev"),
                NodeSocket.fromDuplex(Effect.succeed(client))
              )
            )
          );

          yield* Deferred.await(blocked);
          yield* fs.rename(`${guest}.real`, guest);

          const report = yield* finished(host, hooked(host, step), 2);

          expect(report.status).toBe("done");
          const deleting = step._tag === "remove";
          expect(yield* Fiber.join(session)).toMatchObject({
            _tag: "WrongState",
            machine: "dev",
            state: deleting ? "deleting" : "stopping",
          });
          expect(yield* hooksRun(host)).toStrictEqual([
            "cleaned",
            deleting ? "delete" : "stop",
          ]);
        })
    );
  }

  for (const { step, sent, hook, ends } of leavings) {
    it.effect(
      `a ${step} that asks for its hook reads the VM once, runs the guest's ${hook} hook while it runs, then ends it ${ends}`,
      () =>
        Effect.gen(function* () {
          const host = yield* runner({ as: "smolvm" });

          yield* finished(host, makes("dev"));
          yield* identified(host);
          yield* leaveHooks(host);
          host.fake.observed.length = 0;

          const report = yield* finished(host, hooked(host, sent), 2);

          expect(report.status).toBe("done");
          expect(yield* hooksRun(host)).toStrictEqual([hook]);
          expect(stateOf(host)).toBe(ends);
          expect(host.fake.observed).toStrictEqual([["dev"]]);
        })
    );

    it.effect(
      `a ${step} that doesn't ask for a hook runs none, and ends the VM ${ends}`,
      () =>
        Effect.gen(function* () {
          const host = yield* runner({ as: "smolvm" });

          yield* finished(host, makes("dev"));
          yield* identified(host);
          yield* leaveHooks(host);

          const report = yield* finished(host, sent, 2);

          expect(report.status).toBe("done");
          expect(yield* hooksRun(host)).toStrictEqual([]);
          expect(stateOf(host)).toBe(ends);
        })
    );
  }

  for (const { step, before, sent, ends } of notRunning) {
    it.effect(
      `a ${step} of a VM that isn't running runs no hook, nor tries to`,
      () => {
        const logged: string[] = [];

        return Effect.gen(function* () {
          const host = yield* runner();

          yield* finished(host, makes("dev"));
          yield* finished(host, before, 2);
          yield* identified(host);
          yield* leaveHooks(host);

          const report = yield* finished(host, hooked(host, sent), 3);

          expect(report.status).toBe("done");
          expect(yield* hooksRun(host)).toStrictEqual([]);
          expect(stateOf(host)).toBe(ends);
          expect(logged.join("\n")).toContain("skipped");
        }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
      }
    );
  }

  it.effect(
    "a cancelled stop ends its hook on an older guest without updating it or stopping the VM",
    () =>
      Effect.gen(function* () {
        const { host, guest } = yield* oldGuest;

        yield* guestHook(
          host,
          "stop",
          [
            `trap 'echo ended >>"${leftIn(host)}"; exit 0' TERM`,
            `echo stop >>"${leftIn(host)}"`,
            "sleep 30 & wait",
          ].join("\n")
        );

        const operation = delivery(hooked(host, stopping), 2);

        yield* deliver(host, operation);
        yield* Effect.eventually(read(leftIn(host)));
        yield* host.operations.cancel(operation.id);

        const report = yield* ended(host, operation.id);

        expect(report.status).toBe("cancelled");
        expect(yield* hooksRun(host)).toStrictEqual(["stop", "ended"]);
        expect(yield* read(guest)).toBe(older);
        expect(stateOf(host)).toBe("running");
        expect(host.fake.calls).not.toContain("stop dev");
      })
  );

  for (const [what, unread] of [
    [
      "fails",
      (host: Runner) => {
        host.fake.failNextObserve(new Internal({ message: "agent gone" }));
      },
    ],
    [
      "dies",
      (host: Runner) => {
        host.fake.dieNextObserve();
      },
    ],
  ] as const) {
    it.effect(
      `a delete whose read of the VM ${what} runs no hook, logs it, and goes on`,
      () => {
        const logged: string[] = [];

        return Effect.gen(function* () {
          const host = yield* runner();

          yield* finished(host, makes("dev"));
          yield* identified(host);
          yield* leaveHooks(host);
          unread(host);

          const report = yield* finished(host, hooked(host, removing), 2);

          expect(report.status).toBe("done");
          expect(yield* hooksRun(host)).toStrictEqual([]);
          expect(stateOf(host)).toBe("missing");
          expect(logged.join("\n")).toContain("delete dev goes on");
        }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
      }
    );
  }

  it.effect(
    "a hook that exits 124 is logged as an exit, not a timeout, and its stop goes on",
    () => {
      const logged: string[] = [];

      return Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* identified(host);
        yield* guestHook(
          host,
          "stop",
          'test "$TOKEN" = shutdown-value\necho "$TOKEN"\necho the-shipper-is-down >&2\nexit 124'
        );

        const report = yield* finished(host, hooked(host, stopping), 2);

        expect(report.status).toBe("done");
        expect(stateOf(host)).toBe("stopped");
        expect(logged.join("\n")).toContain(
          "beforeStop: launcher exited with status 124"
        );
        expect(logged.join("\n")).not.toContain("shutdown-value");
        expect(logged.join("\n")).not.toContain("the-shipper-is-down");
      }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
    }
  );

  it.effect(
    "a hook past its step's time limit is cut short, logged, and the delete goes on",
    () => {
      const logged: string[] = [];

      return Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* identified(host);
        yield* guestHook(
          host,
          "delete",
          `echo delete >>"${leftIn(host)}"\nexec sleep 30`
        );

        const report = yield* finished(host, hooked(host, removing, 1), 2);

        expect(report.status).toBe("done");
        expect(yield* hooksRun(host)).toStrictEqual(["delete"]);
        expect(stateOf(host)).toBe("missing");
        expect(logged.join("\n")).toContain(
          "beforeDelete: deadline of 1s exceeded"
        );
      }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
    }
  );

  it.effect(
    "a hook past its time limit whose end isn't confirmed logs that it may still run in the guest, and the delete goes on",
    () => {
      const logged: string[] = [];

      return Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* identified(host);
        yield* guestHook(
          host,
          "delete",
          `echo delete >>"${leftIn(host)}"\nexec sleep 30`
        );

        const operation = delivery(hooked(host, removing, 1), 2);

        yield* deliver(host, operation);
        yield* Effect.eventually(read(leftIn(host)));
        host.fake.failNext(
          "exec",
          new Internal({ message: "the guest went away" })
        );

        const report = yield* ended(host, operation.id);

        expect(report.status).toBe("done");
        expect(stateOf(host)).toBe("missing");
        expect(logged.join("\n")).toContain(
          "could not confirm cleanup of beforeDelete"
        );
      }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
    }
  );

  for (const { guest, hooks, instance } of [
    {
      guest: "lacks the selected executable",
      hooks: false,
      instance: "dev-instance",
    },
    { guest: "has no instance file", hooks: true, instance: undefined },
    {
      guest: "holds another machine's instance",
      hooks: true,
      instance: "src-instance",
    },
  ] as const) {
    it.effect(
      `a running VM whose guest ${guest} runs no hook and its stop goes on`,
      () => {
        const logged: string[] = [];

        return Effect.gen(function* () {
          const host = yield* runner();

          yield* finished(host, makes("dev"));

          yield* instance === undefined
            ? remove(rootOf(host, "var/lib/clankerbox/instance"))
            : identified(host, instance);

          if (hooks) {
            yield* leaveHooks(host);
          }

          const report = yield* finished(host, hooked(host, stopping), 2);

          expect(report.status).toBe("done");
          expect(yield* hooksRun(host)).toStrictEqual([]);
          expect(stateOf(host)).toBe("stopped");
          expect(logged.join("\n")).toContain(
            hooks ? "command not dispatched" : "launcher exited"
          );
        }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
      }
    );
  }

  it.effect(
    "a hook whose command the runtime fails to run is logged, and the step goes on without it",
    () => {
      const logged: string[] = [];

      return Effect.gen(function* () {
        const host = yield* runner({ as: "smolvm" });

        yield* finished(host, makes("dev"));
        yield* identified(host);
        yield* leaveHooks(host);
        host.fake.failNext("exec", new Internal({ message: "agent gone" }));

        const report = yield* finished(host, hooked(host, stopping), 2);

        expect(report.status).toBe("done");
        expect(yield* hooksRun(host)).toStrictEqual([]);
        expect(stateOf(host)).toBe("stopped");
        expect(logged.join("\n")).toContain(
          "beforeStop: command not dispatched"
        );
        expect(logged.join("\n")).not.toContain("agent gone");
      }).pipe(Effect.provide(Logger.layer([capturing(logged)])));
    }
  );

  it.effect(
    "a working machine gets a fresh identity and runs the mandatory reset, but a derived builder skips it",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        const guest = (file: string) =>
          path.join(host.fake.root("dev") ?? "", file);

        yield* finished(host, makes("builder"));

        const root = host.fake.root("builder") ?? "";
        yield* chmod(path.join(root, "var/lib/clankerbox/clankermux"), 0o700);
        yield* guestHook(
          host,
          "new-identity",
          'cat "$CLANKERBOX_ROOT/var/lib/clankerbox/instance" >"$CLANKERBOX_ROOT/reset"',
          "builder"
        );
        yield* finished(host, { _tag: "stop", machine: ref("builder") }, 2);
        yield* finished(host, {
          _tag: "publish",
          machine: ref("builder"),
          copy: copyRef("built"),
        });

        const builder = yield* finished(
          host,
          makes("derived", {
            source: { _tag: "copy", copy: copyRef("built") },
            builder: { beforeSnapshot: { script: "#!/bin/sh\nexit 0\n" } },
          })
        );

        expect(builder.status).toBe("done");
        expect(builder.outcome.prepared).toBe(true);
        expect(
          yield* exists(path.join(host.fake.root("derived") ?? "", "reset"))
        ).toBe(false);

        const report = yield* finished(
          host,
          makes("dev", {
            source: {
              _tag: "copy",
              copy: copyRef("built"),
            },
          })
        );

        expect(report.status).toBe("done");
        expect(report.outcome.prepared).toBe(true);
        expect(yield* read(guest("var/lib/clankerbox/machine-id"))).toBe(
          "dev\n"
        );
        expect(yield* read(guest("reset"))).toBe("dev-instance\n");
        expect(
          (yield* stat(guest("var/lib/clankerbox/guest"))).mode & 0o777
        ).toBe(0o700);
        expect(
          (yield* stat(guest("var/lib/clankerbox/clankermux"))).mode & 0o777
        ).toBe(0o755);
        expect(yield* read(guest("var/lib/clankerbox/instance"))).toBe(
          "dev-instance\n"
        );
      })
  );

  it.effect(
    "a builder prepares without SSH and runs both scripts afresh in the admin home",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        const report = yield* finished(
          host,
          makes("dev", {
            builder: {
              build: {
                script:
                  'test "$TOKEN" = "fresh" && test "$USER" = admin && echo ✓ >built || exit 3\nexport TOKEN=changed\ncd /\n',
              },
              beforeSnapshot: {
                script:
                  'test "$TOKEN" = "fresh" && test -s built && test "$HOME" = /not-home && test "$script" = value && pwd >"$CLANKERBOX_ROOT/build-cwd"\n',
              },
              env: {
                HOME: "/not-home",
                PATH: "/no-tools",
                TOKEN: "fresh",
                script: "value",
              },
            },
          })
        );

        const root = host.fake.root("dev") ?? "";
        expect(yield* read(path.join(root, "build-cwd"))).toBe(
          `${path.join(root, "home/admin")}\n`
        );
        expect(yield* exists(path.join(root, "etc/ssh"))).toBe(false);
        expect(yield* exists(path.join(root, "home/admin/.ssh"))).toBe(false);
        expect(yield* read(path.join(root, "calls"))).not.toContain(
          "openssh-server"
        );
        expect(report.status).toBe("done");
      })
  );
});

layer(NodeServices.layer)((it) => {
  it.effect(
    "host shutdown starts independent hook cleanups together and waits for their deadlines",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const dispatched = yield* Queue.unbounded<string>();
        const cleanups = new Map<string, number[]>();

        const host = yield* runner({
          runtime: (runtime) => ({
            ...runtime,
            exec: ({ name, instance }, { argv, input }) => {
              if (argv.at(-1) === "--end") {
                return Effect.acquireUseRelease(
                  Clock.currentTimeMillis,
                  () => Effect.never,
                  (start) =>
                    Effect.map(Clock.currentTimeMillis, (end) =>
                      cleanups.set(name, [start, end])
                    )
                );
              }

              return Effect.succeed({
                output: input.pipe(
                  Stream.map((bytes, index) =>
                    index === 0
                      ? new TextEncoder().encode(
                          `CBX1 ${new TextDecoder().decode(bytes).trim()} ${version} ${name} ${instance}\n`
                        )
                      : bytes
                  ),
                  Stream.onEnd(Queue.offer(dispatched, name))
                ),
                exitCode: Effect.never,
              });
            },
          }),
        }).pipe(Scope.provide(scope));

        const names = ["one", "two"];

        for (const name of names) {
          keptByRuntime(host, name);
          yield* deliver(
            host,
            delivery({
              _tag: "startup",
              hook: "start",
              machine: ref(name),
              command: { argv: ["sleep", "60"], timeoutSeconds: 60 },
            })
          );
          yield* Queue.take(dispatched);
        }

        const now = yield* Clock.currentTimeMillis;
        const budget = Duration.toMillis(endTimeout);
        const shutdown = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* TestClock.adjust(budget - 1);
        const available = yield* exists(host.dir);
        yield* TestClock.adjust(budget + 1);
        yield* Fiber.join(shutdown);
        expect(available).toBe(true);

        for (const name of names) {
          expect(cleanups.get(name)).toStrictEqual([now, now + budget]);
        }
      })
  );

  it.effect(
    "a stalled guest cannot hold a disconnected session beyond its cleanup budget",
    () =>
      Effect.gen(function* () {
        const eof = yield* Deferred.make<undefined>();
        const warnings: string[] = [];

        const host = yield* runner({
          runtime: (runtime) => ({
            ...runtime,
            exec: (target, { input }) =>
              runtime.exec(target, {
                argv: [
                  "/bin/sh",
                  "-c",
                  `read -r nonce; echo "CBX1 $nonce ${version} dev dev-instance"; cat >/dev/null; exec sleep 60`,
                ],
                input: Stream.onEnd(input, Deferred.succeed(eof, undefined)),
              }),
          }),
        });

        keptByRuntime(host, "dev");

        const client = new Duplex({
          read() {
            this.push(null);
          },
        });

        const session = yield* Effect.forkChild(
          host.operations
            .session(ref("dev"), NodeSocket.fromDuplex(Effect.succeed(client)))
            .pipe(
              Effect.provide(Logger.layer([capturing(warnings)])),
              Effect.timed
            )
        );

        yield* Deferred.await(eof);
        yield* TestClock.adjust(endTimeout);
        const [elapsed] = yield* Fiber.join(session);

        expect(Duration.equals(elapsed, endTimeout)).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("dev");
      })
  );

  it.effect("a partial greeting cannot hold a session open forever", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<undefined>();

      const host = yield* runner({
        runtime: (runtime) => ({
          ...runtime,
          exec: () =>
            Effect.succeed({
              output: Stream.concat(
                Stream.make(new TextEncoder().encode("CBX1 ")),
                Stream.fromEffect(
                  Effect.andThen(
                    Deferred.succeed(reading, undefined),
                    Effect.never
                  )
                )
              ),
              exitCode: Effect.never,
            }),
        }),
      });

      keptByRuntime(host, "dev");

      const refused = yield* Effect.forkChild(refusedSession(host));

      yield* Deferred.await(reading);
      yield* TestClock.adjust("30 seconds");

      expect(yield* Fiber.join(refused)).toMatchObject({
        _tag: "GuestUnavailable",
        reason: "not-ready",
      });
    })
  );

  it.effect("wait answers a step still running after five seconds", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const { entered } = host.fake.holdNext("create");
      const operation = delivery(makes("dev"));

      yield* deliver(host, operation);
      yield* entered;

      const waiting = yield* Effect.forkChild(
        host.operations.wait(operation.id)
      );

      yield* TestClock.adjust("4999 millis");

      expect(waiting.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("1 millis");

      expect((yield* Fiber.join(waiting)).status).toBe("running");
    })
  );

  it.effect(
    "a runtime that doesn't answer a read of a machine's sizes answers Internal",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        keptByRuntime(host, "dev");
        host.fake.holdNext("sizes");

        const reading = yield* Effect.forkChild(
          Effect.flip(
            host.operations.sizes(
              ref("dev", { handle: Handle.make("held-dev") })
            )
          )
        );

        yield* TestClock.adjust(readTimeout);

        expect(
          reading.pollUnsafe() === undefined
            ? "still waiting"
            : (yield* Fiber.join(reading)).message
        ).toBe(
          "the smolvm runtime's read of dev's sizes didn't answer within 9s"
        );
      })
  );

  it.effect("a runtime that doesn't answer a read answers Internal", () =>
    Effect.gen(function* () {
      const host = yield* runner();

      keptByRuntime(host, "dev");
      host.fake.hangNextObserve();

      const reading = yield* Effect.forkChild(
        Effect.flip(
          host.operations.read([
            ref("dev", { handle: Handle.make("held-dev") }),
          ])
        )
      );

      yield* TestClock.adjust(readTimeout);

      expect((yield* Fiber.join(reading)).message).toContain("didn't answer");
    })
  );
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect("a start of a machine the runtime no longer has is refused", () =>
    Effect.gen(function* () {
      const host = yield* runner();
      const ghost = ref("ghost");

      const refused = yield* finished(host, {
        _tag: "start",
        wake: true,
        machine: ghost,
        machines: [],
      });

      expect(errorOf(refused)).toStrictEqual(["failed", "Missing"]);
    })
  );
  it.effect(
    "a machine whose search fails reads unknown, and every other machine on its host reads as it is",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        keptByRuntime(host, "ok");
        keptByRuntime(host, "broken");
        host.fake.failFind("broken", locked);

        const states = yield* host.operations.read([
          ref("ok"),
          ref("broken"),
          ref("gone"),
        ]);

        expect(Object.fromEntries(states)).toStrictEqual({
          ok: "running",
          broken: "unknown",
          gone: "missing",
        });
      })
  );

  it.effect(
    "capacity names a machine whose search fails as unread, as it names one the runtime couldn't read, counts the others, and leaves out one its search finds nothing of",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ ramBudgetMib: 4096 });
        const ok = ref("ok", { handle: Handle.make("held-ok") });

        keptByRuntime(host, "ok");
        keptByRuntime(host, "broken");
        host.fake.failFind("broken", locked);

        const unfound = yield* host.operations.capacity([
          ok,
          ref("broken"),
          ref("gone"),
        ]);

        const found = yield* host.operations.capacity([
          ok,
          ref("broken", { handle: Handle.make("held-broken") }),
          ref("gone"),
        ]);

        expect(unfound).toStrictEqual([
          { resource: "cpu", unread: ["broken"] },
          { resource: "memoryMiB", unread: ["broken"], limit: 4096 },
        ]);
        expect(found).toStrictEqual([
          { resource: "cpu", used: 2 },
          { resource: "memoryMiB", used: 2048, limit: 4096 },
        ]);
      })
  );

  it.effect(
    "a make and a start of another machine go on while one machine's search fails, and admission counts that one at its whole RAM and none its search finds nothing of",
    () =>
      Effect.gen(function* () {
        const host = yield* runner({ ramBudgetMib: 3072 });
        const broken = ref("broken");
        const gone = ref("gone");

        keptByRuntime(host, "broken");
        host.fake.failFind("broken", locked);

        const made = yield* finished(
          host,
          makes("dev", { machines: [broken, gone] })
        );

        const dev = ref("dev");

        const stopped = yield* finished(
          host,
          { _tag: "stop", machine: dev },
          2
        );

        const started = yield* finished(
          host,
          {
            _tag: "start",
            wake: true,
            machine: dev,
            machines: [broken, gone],
          },
          3
        );

        const refused = yield* finished(
          host,
          makes("big", {
            machine: { memoryMiB: 2048 },
            machines: [broken, gone, dev],
          })
        );

        expect([made, stopped, started, refused].map(errorOf)).toStrictEqual([
          ["done", undefined],
          ["done", undefined],
          ["done", undefined],
          ["failed", "Capacity"],
        ]);
        expect(counted(host.fake.calls, "create dev")).toBe(1);
      })
  );

  it.effect(
    "a step on the machine whose search fails fails, and its remove is not done",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        keptByRuntime(host, "broken");
        host.fake.failFind("broken", locked);

        const started = yield* finished(host, {
          _tag: "start",
          wake: true,
          machine: ref("broken"),
          machines: [],
        });

        const removed = yield* finished(
          host,
          {
            _tag: "remove",
            machine: { name: "broken", instance: "broken-instance" },
          },
          2
        );

        expect([started, removed].map(errorOf)).toStrictEqual([
          ["failed", "Internal"],
          ["failed", "Internal"],
        ]);
        expect(removed.error?.message).toContain("database is locked");
        expect(host.fake.machines.has("broken")).toBe(true);
      })
  );

  it.effect(
    "a step whose copy carries no handle reaches the one its runtime derives, with no search that could fail, and on a runtime with no such copy a make from it is Missing",
    () =>
      Effect.gen(function* () {
        const host = yield* runner();

        yield* finished(host, makes("dev"));
        yield* finished(host, { _tag: "stop", machine: ref("dev") }, 2);
        yield* finished(host, publishing);
        host.fake.failFind("build", locked);

        const created = yield* finished(
          host,
          makes("copy", {
            source: {
              _tag: "copy",
              copy: copyRef("build"),
            },
          })
        );

        const deleted = yield* finished(
          host,
          { _tag: "deleteCopy", copy: copyRef("build") },
          2
        );

        const rented = yield* runner({ as: "fixed" });

        const refused = yield* finished(
          rented,
          makes("copy", {
            source: { _tag: "copy", copy: copyRef("build") },
          })
        );

        expect([created.status, deleted.status]).toStrictEqual([
          "done",
          "done",
        ]);
        expect(yield* stored(host, "build")).toBe(false);
        expect(errorOf(refused)).toStrictEqual(["failed", "Missing"]);
        expect(refused.error).toMatchObject({ copy: "build" });
        expect(rented.fake.calls).not.toContain("create copy");
      })
  );
});
