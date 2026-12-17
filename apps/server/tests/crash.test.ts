import type { Report } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { accepts } from "@gjermundgaraba/clankerbox-host/testing";
import {
  GuestUnavailable,
  Internal,
  retryable,
} from "@gjermundgaraba/clankerbox-sdk";
import { DateTime, Duration, Effect, Logger, Option, Schedule } from "effect";
import { expect, vi } from "vite-plus/test";

import { machineChart } from "../src/machine-chart.ts";
import { freshBoot } from "./chart-rows.ts";
import { doubled, expanded } from "./resources.ts";
import {
  applying,
  at,
  callsTo,
  clientOf,
  createWithLogin,
  eventually,
  patched,
  pause,
  plane,
  request,
  seed,
  restartedHost,
  running,
  web,
} from "./support.ts";
import type { Started } from "./support.ts";

const killedPlane = (options?: Parameters<typeof plane>[0]) =>
  Effect.gen(function* () {
    const planned = yield* plane(options);
    const first = yield* planned.start();
    const client = yield* clientOf(first.url);
    const asking = yield* clientOf(first.url, { noWait: true });
    const { fake } = planned.hosts[0]!;
    yield* seed(client);
    fake.calls.length = 0;

    const restart = Effect.gen(function* () {
      yield* first.crash;

      const second = yield* planned.start();

      yield* Effect.addFinalizer(() => second.crash);

      return {
        ...second,
        client: yield* clientOf(second.url),
        rests: (name: string) =>
          eventually(second.store.findMachine(name), (found) =>
            Option.exists(
              found,
              (row) => machineChart.phaseOf(row.state) === "settled"
            )
          ),
        gone: (name: string) =>
          eventually(second.store.findMachine(name), Option.isNone),
      };
    });

    return { planned, first, client, asking, fake, restart };
  });

const counted = (calls: readonly string[], call: string) =>
  calls.filter((seen) => seen === call).length;

const heard = (lines: string[]) =>
  Logger.make(({ message }) => {
    lines.push(String(message));
  });

const adoptsOf = (lines: readonly string[], name: string) =>
  lines.filter((line) => line.startsWith(`adopt ${name}: `)).length;

const unsent = (
  store: Started["store"],
  boot: string,
  name: string,
  seen: "running" | "unknown"
) =>
  applying(store, name, {
    type: "read",
    seen,
    boot: freshBoot(boot),

    id: `unsent-${name}`,
    at: DateTime.makeUnsafe(0),
    stoppedUnasked: new Internal({ message: "stopped unasked" }),
  });

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "restart preserves guest refusals on start and setup receipts without private builder details",
    () =>
      Effect.gen(function* () {
        const { planned, client, restart } = yield* killedPlane();
        const { operations } = planned.hosts[0]!;
        const { machine } = yield* client.createMachine(request);
        const wait = vi.spyOn(operations, "wait");

        const refuse = (
          error: GuestUnavailable,
          outcome: Report["outcome"] = {}
        ) =>
          wait.mockImplementationOnce((id) =>
            Effect.succeed({
              id,
              boot: operations.boot,
              status: "failed",
              outcome,
              error,
            })
          );

        refuse(
          new GuestUnavailable({
            reason: "version",
            message: "raw guest output",
          })
        );

        const start = yield* Effect.flip(
          client.startMachine({ id: machine.id, requestId: "start" })
        );

        expect(retryable(start)).toBe(false);
        refuse(
          new GuestUnavailable({ reason: "identity", id: "private-builder" }),
          { buildStep: "setup" }
        );
        yield* Effect.flip(
          client.createSnapshot({
            ...web,
            requestId: "setup",
            setup: { script: "exit 0" },
          })
        );

        const { client: back } = yield* restart;
        const command = yield* back.lookupRequest({ requestId: "start" });
        const build = yield* back.lookupRequest({ requestId: "setup" });

        expect(command).toMatchObject({
          status: "failed",
          command: "start",
          error: new GuestUnavailable({ reason: "version" }),
        });
        expect(build).toMatchObject({ status: "failed", step: "setup" });
        expect(build.error).toStrictEqual(
          new GuestUnavailable({ reason: "identity" })
        );
      })
  );

  it.effect(
    "a control plane killed mid-create finishes the create when it comes back",
    () =>
      Effect.gen(function* () {
        const planned = yield* plane();
        const [host] = planned.hosts;

        const first = yield* planned.start();
        const client = yield* clientOf(first.url, { noWait: true });

        yield* seed(yield* clientOf(first.url));
        const copying = host!.fake.holdNext("create");

        const requestId = "make";
        const input = { ...request, requestId };

        const {
          id,
          machine: { id: dev },
        } = yield* client.createMachine(input);

        yield* copying.entered;
        yield* first.crash;
        yield* copying.release;

        const second = yield* planned.start();

        yield* Effect.addFinalizer(() => second.crash);

        const row = yield* eventually(second.store.findMachine(dev), (found) =>
          Option.exists(
            found,
            (rest) => machineChart.phaseOf(rest.state) === "settled"
          )
        );

        expect(machineChart.stageOf(Option.getOrThrow(row).state)).toBe("made");
        const back = yield* clientOf(second.url);
        const result = yield* back.lookupRequest({ requestId });
        expect(result).toMatchObject({
          id,
          status: "succeeded",
          machine: { id: dev, state: "running" },
        });
        yield* back.deleteSnapshot({ id: request.snapshot });
        yield* back.deleteMachine({ id: dev });
        expect(yield* back.createMachine(input)).toStrictEqual(result);
        expect(
          yield* Effect.flip(back.createMachine({ ...input, ...doubled }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(
          yield* Effect.flip(back.createSnapshot({ ...web, requestId }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(counted(host!.fake.calls, `create ${dev}`)).toBe(1);
      })
  );

  it.effect(
    "a control plane killed after a make's running report holds the make's handle in its row at restart, and finishes on that machine",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake, restart, first } = yield* killedPlane();

        yield* createWithLogin(client);

        const preparing = fake.holdNext("exec");

        const {
          machine: { id: copy },
        } = yield* asking.createMachine({
          ...request,
          snapshot: "keyed",
        });

        yield* preparing.entered;

        const told = yield* first.store.findMachine(copy).pipe(
          Effect.repeat({
            until: Option.exists(({ handle }) => handle !== undefined),
            schedule: Schedule.spaced(Duration.millis(100)).pipe(
              Schedule.upTo({ duration: Duration.seconds(10) })
            ),
          })
        );

        const second = yield* restart;
        const held = yield* second.store.findMachine(copy);

        yield* preparing.release;

        const rested = yield* second.rests(copy);

        expect(Option.map(held, ({ handle }) => handle)).toStrictEqual(
          Option.some(fake.machines.get(copy)?.handle)
        );
        expect(Option.map(rested, ({ handle }) => handle)).toStrictEqual(
          Option.map(told, ({ handle }) => handle)
        );
        expect(counted(fake.calls, `create ${copy}`)).toBe(1);
      })
  );

  it.effect(
    "a control plane killed mid-delete finishes it, deleting once",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake, restart } = yield* killedPlane();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        const deleting = fake.holdNext("delete");

        const requestId = "erase";
        const deletingOp = yield* asking.deleteMachine({ id: dev, requestId });
        yield* deleting.entered;
        expect(
          yield* Effect.flip(asking.startMachine({ id: dev }))
        ).toMatchObject({ _tag: "Busy" });

        const second = yield* restart;

        yield* deleting.release;
        yield* second.gone(dev);
        const result = yield* second.client.lookupRequest({ requestId });
        expect(result).toMatchObject({
          command: "delete",
          status: "succeeded",
          machine: { id: dev, state: "missing" },
        });
        expect(deletingOp).toMatchObject({ id: result.id });
        expect(
          yield* second.client.deleteMachine({ id: dev, requestId })
        ).toStrictEqual(result);

        expect(fake.calls).toStrictEqual([`exec ${dev}`, `delete ${dev}`]);
        expect(fake.machines.size).toBe(0);
      })
  );

  it.effect("a control plane killed mid-start finishes the start", () =>
    Effect.gen(function* () {
      const { client, asking, fake, restart } = yield* killedPlane();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      yield* client.stopMachine({ id: dev });

      const booting = fake.holdNext("admit");

      yield* asking.startMachine({ id: dev });
      yield* booting.entered;

      const second = yield* restart;

      yield* booting.release;
      yield* second.rests(dev);

      expect(at(yield* second.client.getMachine({ id: dev }))).toStrictEqual([
        "running",
        "running",
        "settled",
      ]);
    })
  );

  it.effect(
    "a control plane killed mid-preparation finishes it, and the machine is made",
    () =>
      Effect.gen(function* () {
        const { asking, fake, restart } = yield* killedPlane();
        const preparing = fake.holdNext("exec");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* preparing.entered;

        const second = yield* restart;

        yield* preparing.release;

        const found = Option.getOrThrow(yield* second.rests(dev));

        expect([
          machineChart.stageOf(found.state),
          found.prepared,
        ]).toStrictEqual(["made", true]);
      })
  );

  it.effect(
    "a control plane that restarts leaves its running machines alone",
    () =>
      Effect.gen(function* () {
        const { client, fake, restart } = yield* killedPlane();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const {
          machine: { id: other },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: other });
        fake.calls.length = 0;

        const second = yield* restart;

        yield* second.rests(dev);
        yield* second.rests(other);
        yield* pause;

        expect(fake.calls).toStrictEqual([]);
        expect(
          (yield* second.client.listMachines()).map(({ id, state }) => [
            id,
            state,
          ])
        ).toStrictEqual([
          [dev, "running"],
          [other, "stopped"],
        ]);
      })
  );

  it.effect(
    "a step recorded but never sent when the control plane died is sent by the next",
    () =>
      Effect.gen(function* () {
        const { client, first, fake, planned, restart } = yield* killedPlane();
        const [host] = planned.hosts;

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        yield* applying(first.store, dev, {
          type: "ask",
          desired: "stopped",
        });
        yield* unsent(first.store, host!.operations.boot, dev, "running");

        const second = yield* restart;

        yield* second.rests(dev);

        expect(fake.calls).toStrictEqual([`exec ${dev}`, `stop ${dev}`]);
        expect(fake.machines.get(dev)?.state).toBe("stopped");
      })
  );

  it.effect(
    "a resize recorded but never sent when the control plane died runs without restarting a VM that has since stopped",
    () =>
      Effect.gen(function* () {
        const { client, first, fake, planned, restart } = yield* killedPlane();
        const [host] = planned.hosts;

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        yield* applying(first.store, dev, {
          type: "resize",
          sizes: doubled,
        });
        yield* unsent(first.store, host!.operations.boot, dev, "running");
        fake.machines.get(dev)!.state = "stopped";
        const second = yield* restart;
        const rest = Option.getOrThrow(yield* second.rests(dev));

        expect(fake.machines.get(dev)?.state).toBe("stopped");
        expect([rest.cpu, rest.diskGiB, rest.resize]).toStrictEqual([
          doubled.cpu,
          doubled.diskGiB,
          undefined,
        ]);
        expect(
          fake.calls.filter((call) => call === `resize ${dev}`)
        ).toHaveLength(1);
      })
  );

  it.effect("a competing resize is not owed after a host restart", () =>
    Effect.gen(function* () {
      const served = yield* running();
      const asking = yield* clientOf(served.url, { noWait: true });
      const client = yield* clientOf(served.url);
      const [host] = served.hosts;
      yield* seed(client);

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      yield* client.stopMachine({ id: dev });

      const resizing = host!.fake.holdNext("resize");

      const op = yield* asking.resizeMachine({ id: dev, ...doubled });
      yield* resizing.entered;
      expect(
        yield* Effect.flip(asking.resizeMachine({ id: dev, ...expanded }))
      ).toMatchObject({ _tag: "Busy", operationId: op.id });
      yield* restartedHost(host!);

      const done = yield* eventually(
        client.getOperation({ id: op.id }),
        ({ status }) => status !== "pending"
      );

      expect(done).toMatchObject({
        status: "failed",
        machine: { cpu: 2, memoryMiB: 4096 },
      });

      const { machine: rest } = yield* client.resizeMachine({
        id: dev,
        ...expanded,
      });

      expect([rest.cpu, rest.memoryMiB]).toStrictEqual([8, 16_384]);
    })
  );

  it.effect(
    "a save reserved before a control plane crash reaches the same host boot exactly once",
    () =>
      Effect.gen(function* () {
        const planned = yield* plane();
        const host = planned.hosts[0]!;
        const first = yield* planned.start();
        const asking = yield* clientOf(first.url, { noWait: true });
        const { wait } = host.operations;

        const reserved = Effect.map(first.store.copies, (rows) =>
          rows.some(({ state }) => state === "publishing.sent")
        );

        const pending = vi
          .spyOn(host.operations, "wait")
          .mockImplementation((id) =>
            Effect.flatMap(Effect.orDie(reserved), (saving) =>
              saving ? Effect.never : wait(id)
            )
          );

        const { id } = yield* asking.createSnapshot(web);
        yield* eventually(reserved, Boolean);
        expect(callsTo(host, "publish")).toStrictEqual([]);
        yield* first.crash;
        pending.mockRestore();
        const saving = host.fake.holdNext("publish");
        const second = yield* planned.start();
        yield* saving.entered;
        vi.spyOn(second.store, "advanceSnapshot").mockReturnValue(Effect.never);
        yield* saving.release;
        yield* eventually(second.store.findSnapshotOperation(id), (op) =>
          Option.exists(op, (build) => build.step === "publish")
        );
        yield* second.crash;
        yield* host.dispose;
        const third = yield* planned.start();
        yield* Effect.addFinalizer(() => third.crash);
        const client = yield* clientOf(third.url);
        expect(yield* client.followOperation({ id })).toMatchObject({
          status: "published",
          cleanupPending: true,
        });
        yield* third.crash;
        const back = yield* restartedHost(host);
        const fourth = yield* planned.start();
        yield* Effect.addFinalizer(() => fourth.crash);
        const resumed = yield* clientOf(fourth.url);

        const operation = yield* eventually(
          resumed.getOperation({ id }),
          (op) =>
            op.status !== "building" &&
            "cleanupPending" in op &&
            !op.cleanupPending
        );

        expect(operation.status).toBe("published");
        expect(callsTo(host, "publish")).toHaveLength(1);
        expect(back.fake.machines.size).toBe(0);
        expect(yield* fourth.store.machines).toStrictEqual([]);
        expect(yield* fourth.store.copies).toHaveLength(1);
      })
  );

  it.effect(
    "a completed upload whose report the publisher lost never replaces the name, and only the publisher clears its reservation",
    () =>
      Effect.gen(function* () {
        const { planned, first, asking, fake, restart } = yield* killedPlane({
          hosts: [{ id: "a" }, { id: "b" }],
          runtime: { runtime: { shared: true } },
        });

        const host = planned.hosts[0]!;

        const original = Option.getOrThrow(
          yield* first.store.current(web.name)
        );

        const saving = fake.holdNext("upload");
        const { id } = yield* asking.createSnapshot(web);
        yield* saving.entered;

        const output = (yield* first.store.copies).find(
          (row) => row.build === id
        )!;

        expect(output.handle).toStrictEqual({
          _tag: "reserved",
          scope: "test",
          instance: output.instance,
        });

        const operation = Option.getOrThrow(
          yield* first.store.operationOn("copy", output.name)
        );

        yield* first.crash;
        yield* saving.release;
        expect((yield* host.operations.wait(operation.id)).status).toBe("done");
        yield* restartedHost(host);
        const second = yield* restart;
        expect(
          yield* second.client.followOperation({ id }).pipe(Effect.flip)
        ).toMatchObject({ _tag: "Internal" });
        yield* eventually(second.store.copies, (rows) => rows.length === 1);
        expect(
          Option.getOrThrow(yield* second.store.current(web.name)).instance
        ).toBe(original.instance);
        expect(callsTo(host, "upload")).toHaveLength(1);
        expect(callsTo(host, "retire")).toStrictEqual([
          `retire ${output.instance}`,
        ]);
      })
  );

  it.effect(
    "restart can dispatch an unsent builder only when all its inputs are still available",
    () =>
      Effect.gen(function* () {
        const planned = yield* plane();
        const host = planned.hosts[0]!;
        const first = yield* planned.start();
        const asking = yield* clientOf(first.url, { noWait: true });

        const blocked = vi
          .spyOn(host.operations, "wait")
          .mockReturnValue(Effect.never);

        const lost = yield* asking.createSnapshot({
          ...web,
          setup: { script: "exit 0" },
        });

        const resumable = yield* asking.createSnapshot({
          ...web,
          name: "plain",
        });

        yield* first.crash;
        blocked.mockRestore();
        expect(callsTo(host, "create")).toStrictEqual([]);
        const second = yield* planned.start();
        yield* Effect.addFinalizer(() => second.crash);
        const client = yield* clientOf(second.url);

        for (const { id, status } of [
          { id: lost.id, status: "failed" },
          { id: resumable.id, status: "published" },
        ]) {
          const done = yield* eventually(
            client.getOperation({ id }),
            (op) =>
              op.status !== "building" &&
              "cleanupPending" in op &&
              !op.cleanupPending
          );

          expect(done.status).toBe(status);
        }

        expect(callsTo(host, "create")).toHaveLength(1);
        expect(yield* second.store.machines).toStrictEqual([]);
        expect(
          (yield* client.listSnapshots()).map(({ name }) => name)
        ).toStrictEqual(["plain"]);
      })
  );

  it.effect(
    "a create pinned before snapshot deletion can still clone its disk after a restart",
    () =>
      Effect.gen(function* () {
        const { client, first, fake, planned, restart } = yield* killedPlane();
        const [host] = planned.hosts;

        const { id: dev } = yield* createWithLogin(client);
        fake.calls.length = 0;

        const source = Option.getOrThrow(yield* first.store.findMachine(dev));

        yield* first.store.insertMachine({
          ...source,
          name: "copy",
          instance: "unsent",
          handle: undefined,
          endpoint: undefined,
          state: "making.due",
          prepared: false,
          hostKey: undefined,
        });
        yield* unsent(first.store, host!.operations.boot, "copy", "unknown");
        yield* client.deleteSnapshot({ id: "keyed" });

        const second = yield* restart;

        const copy = yield* eventually(
          second.client.getMachine({ id: "copy" }),
          ({ phase }) => ["settled", "failed"].includes(phase)
        );

        yield* eventually(second.store.copies, (copies) => copies.length === 1);

        expect([...at(copy), copy.error]).toStrictEqual([
          "running",
          "running",
          "settled",
          undefined,
        ]);
        expect(
          fake.calls.filter(
            (call) => call === "create copy" || call.startsWith("deleteCopy ")
          )
        ).toStrictEqual([
          "create copy",
          expect.stringMatching(/^deleteCopy /u),
        ]);
      })
  );

  it.effect(
    "a make its host lost to a restart is undone, its host finding no VM to delete, and its row says why",
    () =>
      Effect.gen(function* () {
        const served = yield* running();
        const asking = yield* clientOf(served.url, { noWait: true });
        const client = yield* clientOf(served.url);
        const [host] = served.hosts;
        yield* seed(client);
        const creating = host!.fake.holdNext("create");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* creating.entered;
        yield* restartedHost(host!);

        const failed = yield* eventually(
          client.getMachine({ id: dev }),
          ({ phase }) => phase === "failed"
        );

        expect([failed.state, failed.error?._tag]).toStrictEqual([
          "missing",
          "Internal",
        ]);
        expect([
          host!.fake.calls.includes(`delete ${dev}`),
          host!.fake.machines.has(dev),
        ]).toStrictEqual([false, false]);
      })
  );

  it.effect("a stop its host lost to a restart runs again", () =>
    Effect.gen(function* () {
      const served = yield* running({ recheck: Duration.millis(100) });
      const asking = yield* clientOf(served.url, { noWait: true });
      const client = yield* clientOf(served.url);
      const [host] = served.hosts;
      yield* seed(client);

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      const stopping = host!.fake.holdNext("stop");

      yield* asking.stopMachine({ id: dev });
      yield* stopping.entered;
      yield* restartedHost(host!);

      const stopped = yield* eventually(
        client.getMachine({ id: dev }),
        ({ state, phase }) => state === "stopped" && phase === "settled"
      );

      expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
      expect(
        host!.fake.calls.filter((call) => call === `stop ${dev}`)
      ).toHaveLength(2);
    })
  );

  it.effect(
    "a relayed host that restarts is told the machines it holds, once, and reaches each again where its row says",
    () =>
      Effect.gen(function* () {
        const served = yield* running({
          recheck: Duration.millis(50),
          runtime: { runtime: { relayed: true } },
        });

        const client = yield* clientOf(served.url);
        const [host] = served.hosts;

        const made = yield* createWithLogin(client);

        host!.fake.calls.length = 0;
        yield* restartedHost(host!);
        yield* eventually(
          Effect.sync(() => [...host!.fake.calls]),
          (calls) => calls.includes(`relay ${made.id}`)
        );
        yield* Effect.sleep(Duration.millis(200));

        const read = yield* client.getMachine({ id: made.id });

        expect(
          host!.fake.calls.filter((call) => call.startsWith("relay"))
        ).toStrictEqual([`relay ${made.id}`]);
        expect(read.ssh).toStrictEqual(made.ssh);
        expect(yield* accepts(made.ssh?.port ?? 0)).toBe(true);
      })
  );

  it.effect(
    "a published host that restarts is told the machines it holds once",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ recheck: Duration.millis(50) });
        const client = yield* clientOf(served.url);
        const [host] = served.hosts;
        yield* seed(client);
        const lines: string[] = [];

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* restartedHost(host!, { logger: heard(lines) });
        yield* eventually(
          Effect.sync(() => adoptsOf(lines, dev)),
          (adopts) => adopts > 0
        );
        yield* Effect.sleep(Duration.millis(300));

        expect(adoptsOf(lines, dev)).toBe(1);
      })
  );

  it.effect(
    "a host that restarts while its runtime can't find one machine has every other row filled at once, and is adopted again until it finds that one, then no more",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ recheck: Duration.millis(50) });
        const client = yield* clientOf(served.url);
        const [host] = served.hosts;
        yield* seed(client);
        const lines: string[] = [];

        const handleOf = (name: string) =>
          Effect.map(served.store.findMachine(name), (found) =>
            Option.getOrUndefined(Option.map(found, ({ handle }) => handle))
          );

        const {
          machine: { id: ok },
        } = yield* client.createMachine(request);

        const {
          machine: { id: broken },
        } = yield* client.createMachine(request);

        const before = [yield* handleOf(ok), yield* handleOf(broken)];

        for (const name of [ok, broken]) {
          yield* patched(served.store, name, { handle: undefined });
        }

        host!.fake.failFind(
          broken,
          new Internal({ message: "database is locked" })
        );
        yield* restartedHost(host!, { logger: heard(lines) });

        const okHandle = yield* eventually(
          handleOf(ok),
          (handle) => handle !== undefined
        );

        yield* eventually(
          Effect.sync(() => adoptsOf(lines, broken)),
          (adopts) => adopts > 2
        );

        const unfound = yield* handleOf(broken);

        host!.fake.mendFind(broken);

        const recovered = yield* eventually(
          handleOf(broken),
          (handle) => handle !== undefined
        );

        const adopted = adoptsOf(lines, broken);

        yield* Effect.sleep(Duration.millis(300));

        expect([okHandle, unfound, recovered]).toStrictEqual([
          before[0],
          undefined,
          before[1],
        ]);
        expect(adoptsOf(lines, broken)).toBe(adopted);
      })
  );

  it.effect(
    "a control plane that starts while a host is down comes up, and its machines wait for it",
    () =>
      Effect.gen(function* () {
        const { client, planned, restart } = yield* killedPlane({
          recheck: Duration.millis(100),
        });

        const [host] = planned.hosts;

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host!.dispose;

        const second = yield* restart;

        const waiting = yield* eventually(
          second.client.getMachine({ id: dev }),
          ({ phase }) => phase === "waiting"
        );

        yield* restartedHost(host!);

        const back = yield* eventually(
          second.client.getMachine({ id: dev }),
          ({ phase, state }) => phase === "settled" && state === "running"
        );

        expect(waiting.state).toBe("unknown");
        expect(at(back)).toStrictEqual(["running", "running", "settled"]);
      })
  );
});
