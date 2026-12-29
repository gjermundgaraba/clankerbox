import path from "node:path";
import { StatementSync } from "node:sqlite";

import type { MachineState } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Capacity, Internal, Unsizable } from "@gjermundgaraba/clankerbox-sdk";
import type { BuildScript, Machine } from "@gjermundgaraba/clankerbox-sdk";
import {
  exec,
  inspectTerminal,
  runTerminal,
} from "@gjermundgaraba/clankerbox-sdk/node";
import {
  exists,
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Duration, Effect, Exit, Fiber, Latch, Option, Result } from "effect";
import { expect, vi } from "vite-plus/test";

import { standard, doubled } from "./resources.ts";
import {
  at,
  awaitFile,
  clientOf,
  createHooked,
  eventually,
  leaveHook,
  marker,
  pause,
  request,
  seed,
  sessionAt,
  restartedHost,
  withClient,
  web,
} from "./support.ts";

const nodeHook = (script: string, ...args: string[]) =>
  ({
    argv: [process.execPath, "-e", script, ...args],
    timeoutSeconds: 15,
  }) as const;

const installsStart = {
  script: [
    "#!/bin/sh",
    'mkdir -p "$CLANKERBOX_ROOT/etc/clankerbox"',
    'printf "#!/bin/sh\\necho start >>\\"\\$CLANKERBOX_ROOT/starts\\"\\n" >"$CLANKERBOX_ROOT/etc/clankerbox/start"',
    'chmod 755 "$CLANKERBOX_ROOT/etc/clankerbox/start"',
    'echo build >>"$CLANKERBOX_ROOT/builds"',
  ].join("\n"),
  timeoutSeconds: 30,
};

const sizesOf = (machine: {
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly diskGiB: number;
}) => [machine.cpu, machine.memoryMiB, machine.diskGiB];

const idsOf = (listed: readonly Machine[]) => listed.map(({ id }) => id);

const refusal = (machine: Pick<Machine, "phase" | "error">) => [
  machine.phase,
  machine.error?._tag,
];

const served = ({
  build,
  ...options
}: NonNullable<Parameters<typeof withClient>[0]> & {
  readonly build?: BuildScript;
} = {}) =>
  Effect.gen(function* () {
    const plane = yield* withClient(options);
    const { host, client } = plane;
    const asking = yield* clientOf(plane.url, { noWait: true });

    yield* seed(client, {
      ...web,
      source: {
        type: "base",
        name: "ubuntu",
        platform: options.hosts?.[0]?.as === "tart" ? "macos" : "linux",
      },
      ...(build === undefined ? {} : { build }),
    });
    host.fake.calls.length = 0;
    host.fake.activations.length = 0;
    host.fake.observed.length = 0;

    const machine = (id: string) => client.getMachine({ id });

    const row = (name: string) =>
      Effect.map(plane.store.findMachine(name), Option.getOrThrow);

    return {
      ...plane,
      asking,
      fake: host.fake,
      machine,
      row,
      rows: plane.store.machines,
      rests: (id: string) =>
        eventually(machine(id), ({ phase }) => phase === "settled"),
    };
  });

const turned = (
  fake: Effect.Success<ReturnType<typeof served>>["fake"],
  name: string,
  state: MachineState
) => {
  const held = fake.machines.get(name);

  if (held !== undefined) {
    held.state = state;
  }
};

const unready = (
  fake: Effect.Success<ReturnType<typeof served>>["fake"],
  name: string
) => {
  turned(fake, name, "unknown");
};

const failedId = (error: { readonly made?: string }) => {
  expect(error.made).toBeDefined();

  return error.made!;
};

const lostResize = Effect.fnUntraced(function* (
  runtime: "smolvm" | "tart" = "smolvm"
) {
  const plane = yield* served({
    hosts: [{ id: runtime, as: runtime }],
    runtime: { runtime: { ramBudgetMib: 8192 } },
  });

  const { asking, client, fake, host, machine } = plane;

  const {
    machine: { id: dev },
  } = yield* client.createMachine(request);

  yield* client.stopMachine({ id: dev });

  const { entered } = fake.holdNext("resize");

  const grown = { ...doubled, diskGiB: 149 };
  yield* asking.resizeMachine({ id: dev, ...grown });
  yield* entered;

  if (runtime === "tart") {
    fake.resizedTo(dev, { cpu: grown.cpu, memoryMiB: grown.memoryMiB });
  } else {
    fake.resizedTo(dev, grown);
    fake.failNext("sizes", new Internal({ message: "status failed" }));
  }

  const restarted = yield* restartedHost(host);

  const shown = yield* eventually(
    machine(dev),
    ({ phase }) => phase === "failed"
  );

  return { ...plane, dev, grown, shown, restarted };
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a clone gets its own identity without repeating the build or running a disk start script",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({ build: installsStart });

        const { machine: made } = yield* client.createMachine(request);

        const root = fake.root(made.id) ?? "";

        expect(made).toMatchObject({
          runtime: "smolvm",
          origin: { type: "snapshot", name: "web" },
          state: "running",
          desired: "running",
          phase: "settled",
        });
        expect(made.error).toBeUndefined();
        expect(
          yield* read(path.join(root, "var/lib/clankerbox/machine-id"))
        ).toBe(`${made.id}\n`);
        expect(made.startup).toStrictEqual({ _tag: "ready" });
        yield* client.stopMachine({ id: made.id });
        yield* client.startMachine({ id: made.id });
        expect(yield* exists(path.join(root, "starts"))).toBe(false);
        expect(yield* read(path.join(root, "builds"))).toBe("build\n");
      })
  );

  it.effect(
    "a running resize and delete use each boot's selection and each request's environment",
    () =>
      Effect.gen(function* () {
        const { client, dir } = yield* served();
        const file = path.join(dir, "leave");

        const id = yield* createHooked(client, {
          name: "web",
          beforeStop: leaveHook(file, "first", "resize"),
          beforeDelete: leaveHook(file, "old"),
        });

        yield* client.saveHooks({
          name: "web",
          initialize: marker(file, "too-late"),
          start: marker(file, "new"),
          beforeStop: leaveHook(file, "later"),
          beforeDelete: leaveHook(file, "second", "delete"),
        });
        yield* client.resizeMachine({
          id,
          ...doubled,
          env: { CBX_LEAVE: "resize", CBX_PASS: "resize" },
        });
        yield* client.deleteMachine({ id, env: { CBX_LEAVE: "delete" } });

        expect(yield* read(file)).toBe("first:env\nnew:resize\nsecond:env\n");
      })
  );

  it.effect(
    "a hook's own deadline lets stop finish; a stopped machine runs nothing on resize or delete",
    () =>
      Effect.gen(function* () {
        const { client, fake, dir } = yield* served({
          hosts: [{ id: "mac", as: "tart" }],
        });

        const file = path.join(dir, "leave");

        const id = yield* createHooked(client, {
          name: "slow",
          beforeStop: {
            argv: ["/bin/sh", "-ec", 'echo stop >>"$0"; exec sleep 60', file],
            timeoutSeconds: 1,
          },
          beforeDelete: leaveHook(file, "delete"),
        });

        const { machine: stopped } = yield* client.stopMachine({ id });

        expect(stopped).toMatchObject({ state: "stopped", phase: "settled" });
        expect(fake.machines.get(id)?.state).toBe("stopped");
        yield* client.resizeMachine({ id, ...doubled });
        yield* client.deleteMachine({ id });
        expect(yield* read(file)).toBe("stop\n");
      })
  );

  it.effect(
    "reset denies sessions even while running; failure undoes the clone without beforeDelete",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const entered = path.join(dir, "reset");
        const release = path.join(dir, "go");

        const { client, asking, row, url } = yield* served({
          build: {
            script: [
              "#!/bin/sh",
              'mkdir -p "$CLANKERBOX_ROOT/etc/clankerbox"',
              'cd "$CLANKERBOX_ROOT/etc/clankerbox"',
              "cat >new-identity <<'EOF'",
              "#!/bin/sh",
              `: >"${entered}"`,
              `while [ ! -e "${release}" ]; do sleep 0.05; done`,
              "exit 1",
              "EOF",
              "chmod 755 new-identity",
            ].join("\n"),
          },
        });

        const left = path.join(dir, "deleted");
        yield* client.saveHooks({
          name: "web",
          initialize: marker(left, "initialize"),
          beforeDelete: leaveHook(left, "delete"),
        });
        const op = yield* asking.createMachine({ ...request, hooks: "web" });
        const { id } = op.machine;
        yield* awaitFile(entered);
        expect((yield* client.getMachine({ id })).state).toBe("running");
        expect(
          yield* Effect.flip(client.holdMachine({ id, viewer: true }))
        ).toMatchObject({ _tag: "Busy" });
        expect(yield* Effect.flip(sessionAt(url, id))).toMatchObject({
          _tag: "NotMade",
        });
        expect(yield* Effect.flip(sessionAt(url, "other"))).toMatchObject({
          _tag: "NotFound",
        });
        yield* write(release, "");
        expect(
          yield* Effect.flip(client.followOperation({ id: op.id }))
        ).toMatchObject({
          _tag: "ScriptFailed",
          script: "preparation",
        });
        yield* eventually(row(id), ({ state }) => state === "undone");
        expect(yield* Effect.flip(client.holdMachine({ id }))).toMatchObject({
          _tag: "NotFound",
        });
        const failed = yield* client.getOperation({ id: op.id });
        expect(failed).not.toHaveProperty("machine.startup");
        expect(yield* exists(left)).toBe(false);
      })
  );

  it.effect(
    "diagnostic exec can unblock initialize and ready while the create is still pending",
    () =>
      Effect.gen(function* () {
        const { client, asking, dir, url } = yield* served();

        const hold = (hook: string) =>
          marker(
            path.join(dir, hook),
            hook,
            'while [ ! -e "$1.go" ]; do sleep 0.05; done'
          );

        yield* client.saveHooks({
          name: "web",
          initialize: hold("initialize"),
          ready: hold("ready"),
        });
        const op = yield* asking.createMachine({ ...request, hooks: "web" });
        const { id } = op.machine;

        for (const hook of ["initialize", "ready"]) {
          const file = path.join(dir, hook);
          yield* awaitFile(file);
          expect(yield* client.getMachine({ id })).toMatchObject({
            state: "running",
            phase: "starting",
            startup: { _tag: "pending", hook },
          });
          expect((yield* client.getOperation({ id: op.id })).status).toBe(
            "pending"
          );

          expect(yield* Effect.flip(client.holdMachine({ id }))).toMatchObject({
            _tag: "Busy",
            operationId: op.id,
          });
          const { holdId } = yield* client.holdMachine({ id, viewer: true });

          const session = yield* sessionAt(url, id).pipe(
            Effect.timeout("5 seconds")
          );

          expect(
            yield* Effect.flip(
              runTerminal(session, { argv: ["false"], keepAwake: true })
            )
          ).toMatchObject({ _tag: "Busy", operationId: op.id });

          expect(
            yield* exec(session, {
              argv: ["/bin/sh", "-ec", ': >"$0.go"', file],
              stdout: () => Effect.void,
              stderr: () => Effect.void,
            })
          ).toStrictEqual({ _tag: "Exited", code: 0 });
          yield* client.releaseHold({ id, holdId });
        }

        expect(yield* client.followOperation({ id: op.id })).toMatchObject({
          machine: { startup: { _tag: "ready" } },
        });
      })
  );

  it.effect(
    "a labelled service survives equal resize, readiness repair and a warm resume",
    () =>
      Effect.gen(function* () {
        const { client, fake, url } = yield* served();

        yield* client.saveHooks({
          name: "web",
          initialize: nodeHook(
            'require("node:fs").writeFileSync("api.cjs", process.argv[1])',
            `
              const fs = require("node:fs")
              if (process.env.CBX_PASS || process.env.CLANKERBOX_EXEC) process.exit(1)
              const api = require("node:http").createServer((_, res) => {
                res.statusCode = fs.existsSync("repaired") ? 200 : 503
                res.end(String(process.pid))
              })
              api.listen(0, "127.0.0.1", () => {
                fs.writeFileSync("bound", String(api.address().port))
                fs.renameSync("bound", "port")
              })
            `
          ),
          start: nodeHook(`
            const mux = (...args) => require("node:child_process").execFileSync(
              process.env.CLANKERBOX_ROOT + "/var/lib/clankerbox/clankermux", args, { encoding: "utf8" }
            ).trim()
            const live = JSON.parse(mux("--json", "list")).filter(
              s => s.label === "project-api" && s.status === "running"
            )
            if (live.length > 1 || (live.length && !live[0].pid)) process.exit(1)
            const id = live[0]?.id ?? mux("create", "--label", "project-api",
              "--cwd", process.cwd(), "--", process.execPath, "api.cjs")
            require("node:fs").appendFileSync("trace", id + "\\n")
          `),
          ready: nodeHook(`
            import fs from "node:fs"
            import { setTimeout } from "node:timers/promises"
            while (!fs.existsSync("port")) await setTimeout(20)
            const response = await fetch("http://127.0.0.1:" + fs.readFileSync("port", "utf8"))
            if (response.status === 503) process.exit(23)
            if (!response.ok) process.exit(1)
            fs.appendFileSync("trace", await response.text() + "\\n")
          `),
        });

        const { machine } = yield* client.createMachine({
          ...request,
          hooks: "web",
          env: { CBX_PASS: "private" },
        });

        expect(machine.startup).toStrictEqual({
          _tag: "notReady",
          hook: "ready",
          reason: { _tag: "exit", status: 23 },
        });
        const { id } = machine;
        const trace = path.join(fake.root(id) ?? "", "home/admin/trace");
        const terminal = { id: (yield* read(trace)).trim() };
        const link = yield* sessionAt(url, id);
        const { pid } = yield* inspectTerminal(link, terminal);
        expect(pid).toBeDefined();
        const { holdId } = yield* client.holdMachine({ id, viewer: true });

        const same = yield* client.resizeMachine({
          id,
          ...standard,
          force: true,
        });

        expect(same.machine).toStrictEqual(machine);
        yield* client.renewHold({ id, holdId });
        expect(
          yield* exec(link, {
            argv: [
              "/bin/sh",
              "-ec",
              ': >"$CLANKERBOX_ROOT/home/admin/repaired"',
            ],
            stdout: () => Effect.void,
            stderr: () => Effect.void,
          })
        ).toStrictEqual({ _tag: "Exited", code: 0 });

        expect(
          (yield* client.retryMachine({ id })).machine.startup
        ).toStrictEqual({ _tag: "ready" });
        turned(fake, id, "stopped");
        expect(
          (yield* client.startMachine({ id, holdId })).machine.startup
        ).toStrictEqual({ _tag: "ready" });
        yield* client.releaseHold({ id, holdId });
        expect(yield* read(trace)).toBe(`${terminal.id}\n${pid}\n`.repeat(2));
        expect(
          yield* inspectTerminal(yield* sessionAt(url, id), terminal)
        ).toMatchObject({ label: "project-api", status: "running", pid });
        yield* client.deleteMachine({ id });
      })
  );

  it.effect(
    "a failed initializer blocks later boots, even when removed; retry uses only the current boot's selection",
    () =>
      Effect.gen(function* () {
        const { client, fake, dir } = yield* served();
        const file = path.join(dir, "runs");
        const name = "web";
        yield* client.saveHooks({
          name,
          initialize: marker(file, "old", "exit 23"),
          start: marker(file, "too-early"),
        });

        const { machine } = yield* client.createMachine({
          ...request,
          hooks: name,
          env: { CBX_PASS: "first" },
        });

        const { id, startup } = machine;
        expect(startup).toStrictEqual({
          _tag: "notReady",
          hook: "initialize",
          reason: { _tag: "exit", status: 23 },
        });
        expect(
          yield* client.withMachine({ id }, (outer) =>
            client.withMachine({ id }, (inner) =>
              Effect.succeed([outer.startup, inner.startup])
            )
          )
        ).toStrictEqual([startup, startup]);
        yield* client.saveHooks({ name, ready: marker(file, "too-early") });
        fake.calls.length = 0;
        expect(
          (yield* client.startMachine({ id })).machine.startup
        ).toStrictEqual(startup);
        expect(fake.calls).toStrictEqual([]);
        expect(
          (yield* client.retryMachine({ id })).machine.startup
        ).toStrictEqual(startup);

        for (const measured of [false, true]) {
          turned(fake, id, "stopped");
          const resize = client.resizeMachine({ id, ...standard });

          if (measured) {
            yield* resize;
          } else {
            fake.failNext("sizes", new Internal({ message: "unreadable" }));
            expect(yield* Effect.flip(resize)).toMatchObject({
              _tag: "CheckFailed",
            });
          }

          turned(fake, id, "running");
          fake.calls.length = 0;
          expect(
            yield* client.withMachine({ id }, (found) =>
              Effect.succeed(found.startup)
            )
          ).toStrictEqual(startup);
          expect(fake.calls).toContain(`exec ${id}`);
          expect(fake.calls).not.toContain(`start ${id}`);
        }

        turned(fake, id, "stopped");
        expect(yield* Effect.flip(client.retryMachine({ id }))).toMatchObject({
          _tag: "WrongState",
        });
        expect(
          (yield* client.startMachine({ id })).machine.startup
        ).toStrictEqual(startup);
        expect(yield* Effect.flip(client.retryMachine({ id }))).toMatchObject({
          _tag: "Conflict",
        });

        yield* client.saveHooks({
          name,
          initialize: marker(file, "fixed"),
          start: marker(file, "start"),
          ready: marker(file, "ready"),
        });
        yield* client.stopMachine({ id });
        expect(
          (yield* client.startMachine({ id })).machine.startup
        ).toStrictEqual(startup);

        const fixed = yield* client.retryMachine({
          id,
          env: { CBX_PASS: "repair" },
        });

        expect(fixed.machine.startup).toStrictEqual({ _tag: "ready" });
        yield* client.retryMachine({ id });
        yield* client.stopMachine({ id });
        yield* client.startMachine({ id, env: { CBX_PASS: "resume" } });
        expect(yield* read(file)).toBe(
          "old:first\nold:\nfixed:repair\nstart:repair\nready:repair\nstart:resume\nready:resume\n"
        );
      })
  );

  it.effect("stopping a stopped machine keeps its reservation", () =>
    Effect.gen(function* () {
      const { client, fake } = yield* served();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      turned(fake, dev, "stopped");
      fake.calls.length = 0;

      const { holdId } = yield* client.holdMachine({ id: dev });
      fake.failNextObserve(
        new Internal({ message: "private runtime diagnostic" })
      );

      const failed = yield* Effect.flip(
        client.stopMachine({ id: dev, force: true })
      );

      expect(failed).toMatchObject({
        _tag: "CheckFailed",
        action: "stopMachine",
      });
      expect(failed.message).not.toContain("private runtime diagnostic");
      const { machine: again } = yield* client.stopMachine({ id: dev });

      expect(at(again)).toStrictEqual(["stopped", "stopped", "settled"]);
      expect(fake.calls).toStrictEqual([]);
      turned(fake, dev, "running");
      yield* client.startMachine({ id: dev, holdId });
      expect(fake.calls).toContain(`exec ${dev}`);
      expect(fake.calls).not.toContain(`start ${dev}`);
    })
  );

  it.effect(
    "get and list show loss before the sweep without changing saved outcomes",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();
        const created = yield* client.createMachine(request);

        const stopped = yield* client.stopMachine({
          id: (yield* client.createMachine(request)).machine.id,
        });

        const running = created.machine.id;
        turned(fake, running, "restricted");
        expect(
          yield* Effect.flip(client.startMachine({ id: running }))
        ).toMatchObject({ _tag: "WrongState" });
        fake.machines.clear();

        const listed = yield* client.listMachines();

        for (const saved of [created, stopped]) {
          const { id } = saved.machine;

          const lost = {
            id,
            state: "missing",
            phase: "lost",
            desired: saved.machine.desired,
          };

          expect(yield* machine(id)).toMatchObject(lost);
          expect(listed).toContainEqual(expect.objectContaining(lost));
          expect(yield* client.getOperation({ id: saved.id })).toStrictEqual(
            saved
          );
        }
      })
  );

  it.effect(
    "a held read answers at the write that rests the machine, and at its bound when none does",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });

        const starting = fake.holdNext("start");

        yield* asking.startMachine({ id: dev });
        yield* starting.entered;

        const readsBefore = fake.observed.length;

        const [bounded, unrested] = yield* Effect.timed(
          client.getMachine({ id: dev, holdSeconds: 1 })
        );

        const hostReads = fake.observed.length - readsBefore;

        const resting = yield* Effect.forkChild(
          Effect.timed(client.getMachine({ id: dev, holdSeconds: 5 }))
        );

        yield* pause;
        yield* starting.release;

        const [woken, rested] = yield* Fiber.join(resting);

        expect([unrested.phase, hostReads]).toStrictEqual(["starting", 1]);
        expect(Duration.toMillis(bounded)).toBeGreaterThanOrEqual(1000);
        expect(at(rested)).toStrictEqual(["running", "running", "settled"]);
        expect(Duration.toMillis(woken)).toBeLessThan(4000);
      })
  );

  it.effect(
    "held reads of one row each answer at the write that rests it, or at their own bound",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake } = yield* served();
        const making = fake.holdNext("create");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* making.entered;

        const holding = (holdSeconds: number) =>
          Effect.forkChild(
            Effect.timed(client.getMachine({ id: dev, holdSeconds }))
          );

        const short = yield* holding(1);
        const long = yield* Effect.all([holding(5), holding(5), holding(5)]);
        const [bounded, unrested] = yield* Fiber.join(short);

        yield* making.release;

        const answered = yield* Effect.forEach(long, Fiber.join);
        const waits = answered.map(([waited]) => Duration.toMillis(waited));

        expect(unrested.phase).toBe("creating");
        expect(Duration.toMillis(bounded)).toBeGreaterThanOrEqual(1000);
        expect(answered.map(([, machine]) => at(machine))).toStrictEqual([
          ["running", "running", "settled"],
          ["running", "running", "settled"],
          ["running", "running", "settled"],
        ]);
        expect(Math.max(...waits)).toBeLessThan(4000);
      })
  );

  it.effect("a list reads a host's machines in one read", () =>
    Effect.gen(function* () {
      const { client, fake } = yield* served();

      const {
        machine: { id: a },
      } = yield* client.createMachine(request);

      const {
        machine: { id: b },
      } = yield* client.createMachine(request);

      fake.observed.length = 0;

      const listed = yield* client.listMachines();

      expect(listed.map(({ id, state }) => [id, state])).toStrictEqual([
        [a, "running"],
        [b, "running"],
      ]);
      expect(fake.observed).toStrictEqual([[a, b]]);
    })
  );

  it.effect(
    "a read of every machine that fails reads them all unknown, and a list goes on to answer",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: a },
        } = yield* client.createMachine(request);

        const {
          machine: { id: b },
        } = yield* client.createMachine(request);

        fake.failNextObserve(new Internal({ message: "tart list exited 1" }));

        const listed = yield* client.listMachines();

        expect(listed.map(({ id, state }) => [id, state])).toStrictEqual([
          [a, "unknown"],
          [b, "unknown"],
        ]);
        expect((yield* machine(b)).state).toBe("running");
      })
  );

  it.effect(
    "a stop waits for a readable machine, keeping only the accepted environment",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine, dir } = yield* served({
          recheck: Duration.millis(200),
        });

        const file = path.join(dir, "leave");

        const dev = yield* createHooked(client, {
          name: "web",
          beforeStop: leaveHook(file, "stop", "accepted"),
        });

        unready(fake, dev);
        fake.calls.length = 0;

        const input = {
          id: dev,
          requestId: "stop",
          env: { CBX_LEAVE: "accepted", EMPTY: "" },
        };

        const stop = yield* Effect.forkChild(client.stopMachine(input));

        const unread = yield* eventually(
          machine(dev),
          ({ phase, desired }) => phase === "waiting" && desired === "stopped"
        );

        expect(
          yield* Effect.flip(
            client.stopMachine({
              ...input,
              env: { CBX_LEAVE: "changed", EMPTY: "" },
            })
          )
        ).toMatchObject({ _tag: "Conflict" });

        const whileUnread = [...fake.calls];

        turned(fake, dev, "running");

        const result = yield* Fiber.join(stop);
        expect(
          yield* client.stopMachine({
            ...input,
            env: { EMPTY: "", CBX_LEAVE: "accepted" },
          })
        ).toStrictEqual(result);

        expect(at(unread)).toStrictEqual(["unknown", "stopped", "waiting"]);
        expect(whileUnread).toStrictEqual([]);
        expect(at(result.machine)).toStrictEqual([
          "stopped",
          "stopped",
          "settled",
        ]);
        expect(yield* read(file)).toBe("stop:env\n");
      })
  );

  it.effect(
    "a create whose machine can't be read after its make reads waiting, and the recheck that reads it settles it",
    () =>
      Effect.gen(function* () {
        const { asking, fake, machine, rests } = yield* served({
          recheck: Duration.millis(200),
        });

        const preparing = fake.holdNext("exec");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* preparing.entered;
        unready(fake, dev);
        yield* preparing.release;

        yield* eventually(
          machine(dev),
          ({ phase, state }) => phase === "waiting" && state === "unknown"
        );
        yield* Effect.sleep(Duration.millis(300));

        const unread = yield* machine(dev);

        turned(fake, dev, "running");

        const settled = yield* rests(dev);

        expect(at(unread)).toStrictEqual(["unknown", "running", "waiting"]);
        expect(at(settled)).toStrictEqual(["running", "running", "settled"]);
      })
  );

  it.effect(
    "a read of runtime state that dies reads unknown, and the machine lives on",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.dieNextObserve();

        const died = yield* machine(dev);
        const { machine: stopped } = yield* client.stopMachine({ id: dev });

        expect([died.state, at(stopped)]).toStrictEqual([
          "unknown",
          ["stopped", "stopped", "settled"],
        ]);
      })
  );

  it.effect(
    "a step that dies fails with Internal, whose message leaves the cause to the host log",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.dieNext("admit", "admit blew up");

        const error = yield* Effect.flip(client.startMachine({ id: dev }));
        const got = yield* machine(dev);

        expect(error._tag).toBe("Internal");
        expect(error.message).toContain("the host log has why");
        expect(error.message).not.toContain("admit blew up");
        expect(refusal(got)).toStrictEqual(["failed", "Internal"]);
      })
  );

  it.effect(
    "one machine the runtime can't read is unknown, and the list still reads the rest",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served();

        const {
          machine: { id: a },
        } = yield* client.createMachine(request);

        const {
          machine: { id: b },
        } = yield* client.createMachine(request);

        unready(fake, a);

        const listed = yield* client.listMachines();

        expect(listed.map(({ id, state }) => [id, state])).toStrictEqual([
          [a, "unknown"],
          [b, "running"],
        ]);
      })
  );

  it.effect(
    "a failed observation shows waiting for lost, running and stopped machines",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served();

        const {
          machine: { id: gone },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: gone });
        fake.machines.clear();
        yield* Effect.flip(client.startMachine({ id: gone }));

        const { machine: made } = yield* client.createMachine(request);

        const {
          machine: { id: idle },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: idle });
        fake.failNextObserve(new Internal({ message: "host frozen" }));

        const listed = yield* client.listMachines();

        expect(
          listed.map(({ id, state, phase }) => [id, state, phase])
        ).toStrictEqual([
          [gone, "unknown", "waiting"],
          [made.id, "unknown", "waiting"],
          [idle, "unknown", "waiting"],
        ]);
      })
  );

  it.effect(
    "a create refused at admission creates nothing, and its row says why",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        fake.failNext("admit", new Capacity({ message: "no room" }));

        const error = yield* Effect.flip(client.createMachine(request));
        const dev = failedId(error);

        expect([error._tag, error.message]).toStrictEqual([
          "Capacity",
          "no room",
        ]);
        expect(refusal(yield* machine(dev))).toStrictEqual([
          "failed",
          "Capacity",
        ]);
        expect(fake.machines.size).toBe(0);
        expect(fake.calls).toStrictEqual([`admit ${dev}`]);
      })
  );

  it.effect(
    "a request on a machine whose create failed says so, with its error, as a list shows it failed",
    () =>
      Effect.gen(function* () {
        const { client, fake, url } = yield* served();

        fake.failNext("admit", new Capacity({ message: "no room" }));
        const dev = failedId(yield* Effect.flip(client.createMachine(request)));

        const errors = [
          yield* Effect.flip(client.startMachine({ id: dev })),
          yield* Effect.flip(client.stopMachine({ id: dev })),
          yield* Effect.flip(sessionAt(url, dev)),
          yield* Effect.flip(client.resizeMachine({ id: dev, ...doubled })),
        ];

        const [listed] = yield* client.listMachines();

        expect(listed).toMatchObject({
          phase: "failed",
          error: { message: "no room" },
        });

        for (const error of errors) {
          expect(error).toMatchObject({
            _tag: "NotFound",
            id: dev,
          });
          expect(error.message).toContain("no room");
        }
      })
  );

  it.effect(
    "a start refused at admission rests failed with the refusal, and the next start tries again",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.failNext("admit", new Capacity({ message: "no room" }));

        const error = yield* Effect.flip(client.startMachine({ id: dev }));
        const got = yield* machine(dev);
        const { machine: retried } = yield* client.startMachine({ id: dev });

        expect(error._tag).toBe("Capacity");
        expect([...at(got), got.error?._tag]).toStrictEqual([
          "stopped",
          "running",
          "failed",
          "Capacity",
        ]);
        expect([...at(retried), retried.error]).toStrictEqual([
          "running",
          "running",
          "settled",
          undefined,
        ]);
      })
  );

  it.effect(
    "a create whose native work failed deletes what it left, and its row answers the failure",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        fake.failNext("create", new Internal({ message: "krun EINVAL" }));

        const error = yield* Effect.flip(client.createMachine(request));
        const dev = failedId(error);
        const got = yield* machine(dev);

        expect([error._tag, error.message]).toStrictEqual([
          "Internal",
          "krun EINVAL",
        ]);
        expect([got.state, got.phase, got.error?.message]).toStrictEqual([
          "missing",
          "failed",
          "krun EINVAL",
        ]);
        expect(fake.calls).toStrictEqual([
          `admit ${dev}`,
          `create ${dev}`,
          `delete ${dev}`,
        ]);
      })
  );

  it.effect(
    "a delete removes a failed create's row at once, calling nothing",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served();

        fake.failNext("create", new Internal({ message: "krun EINVAL" }));
        const dev = failedId(yield* Effect.flip(client.createMachine(request)));
        fake.calls.length = 0;

        yield* client.deleteMachine({ id: dev });

        expect(yield* rows).toStrictEqual([]);
        expect(fake.calls).toStrictEqual([]);
      })
  );

  it.effect(
    "a step its host refuses, having seen a later one on the machine, is given up and decided afresh, not retried as unreachable",
    () =>
      Effect.gen(function* () {
        const { client, host, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host.operations.run({
          id: "from-another-store",
          boot: host.operations.boot,
          sequence: 10,
          step: { _tag: "remove", machine: { name: dev, instance: "old" } },
        });

        const answer = yield* Effect.timeoutOption(
          client.stopMachine({ id: dev }),
          Duration.seconds(4)
        );

        expect(Option.isSome(answer)).toBe(true);
        expect(at(yield* machine(dev))).toStrictEqual([
          "stopped",
          "stopped",
          "settled",
        ]);
      })
  );

  it.effect(
    "a failed create whose delete fails is still reclaimed at recheck",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served({
          recheck: Duration.millis(200),
        });

        fake.failNext("create", new Internal({ message: "krun EINVAL" }));
        fake.failNext("delete", new Internal({ message: "EBUSY" }));
        yield* Effect.flip(client.createMachine(request));
        yield* eventually(rows, ([found]) => found?.state === "undone");
        expect(fake.machines.size).toBe(0);
      })
  );

  it.effect("a failed create's row expires", () =>
    Effect.gen(function* () {
      const { client, fake, rows } = yield* served({
        recheck: Duration.millis(100),
        failedRowsLast: Duration.millis(50),
      });

      fake.failNext("create", new Internal({ message: "krun EINVAL" }));
      yield* Effect.flip(client.createMachine(request));

      expect(yield* eventually(rows, (all) => all.length === 0)).toStrictEqual(
        []
      );
    })
  );

  it.effect(
    "only a failed create's row expires: a failed step keeps its machine",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served({
          recheck: Duration.millis(50),
          failedRowsLast: Duration.millis(1),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.failNext("stop", new Internal({ message: "guest didn't flush" }));
        yield* Effect.flip(client.stopMachine({ id: dev }));
        yield* Effect.sleep(Duration.millis(200));

        expect(yield* rows).toHaveLength(1);
      })
  );

  it.effect(
    "a create a caller left before it failed is deleted all the same",
    () =>
      Effect.gen(function* () {
        const { asking, fake, row } = yield* served();
        const { release, entered } = fake.holdNext("admit");

        fake.failNext("create", new Internal({ message: "krun EINVAL" }));

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* entered;
        yield* release;

        yield* eventually(row(dev), ({ state }) => state === "undone");

        expect(fake.calls).toContain(`delete ${dev}`);
      })
  );

  it.effect(
    "a stop and a delete of a made machine are never refused for an earlier failure",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.failNext("start", new Internal({ message: "crun create failed" }));
        yield* Effect.flip(client.startMachine({ id: dev }));

        const { machine: stopped } = yield* client.stopMachine({ id: dev });

        fake.failNext("stop", new Internal({ message: "guest didn't flush" }));

        for (const held of fake.machines.values()) {
          held.state = "running";
        }

        const { holdId } = yield* client.holdMachine({ id: dev });

        const stopFailed = yield* Effect.flip(
          client.stopMachine({ id: dev, force: true })
        );

        expect(stopFailed.operationId).toBeDefined();
        expect(
          yield* Effect.flip(client.renewHold({ id: dev, holdId }))
        ).toMatchObject({ _tag: "HoldLost" });

        yield* client.deleteMachine({ id: dev });

        expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(stopFailed.message).toBe("guest didn't flush");
        expect(yield* rows).toStrictEqual([]);
      })
  );

  it.effect(
    "a delete of a machine that doesn't exist answers it was absent",
    () =>
      Effect.gen(function* () {
        const { client } = yield* served();

        const absent = { id: "gone", requestId: "erase" };
        expect(yield* client.deleteMachine(absent)).toBe("absent");
        expect(
          yield* client.lookupRequest({ requestId: absent.requestId })
        ).toMatchObject({
          refused: { _tag: "NotFound", action: "deleteMachine", ...absent },
        });
        expect(
          (yield* Effect.flip(client.getMachine({ id: "gone" })))._tag
        ).toBe("NotFound");
      })
  );

  it.effect(
    "a made machine the runtime no longer has is lost: a start is Missing and stays lost, and a delete removes it",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.machines.clear();
        fake.calls.length = 0;

        const error = yield* Effect.flip(client.startMachine({ id: dev }));
        const got = yield* machine(dev);

        yield* client.deleteMachine({ id: dev });

        expect([error._tag, error.message]).toStrictEqual([
          "Missing",
          `machine ${dev} is missing from the smolvm runtime; delete it`,
        ]);
        expect(at(got)).toStrictEqual(["missing", "running", "lost"]);
        expect(fake.calls).toStrictEqual([`delete ${dev}`]);
      })
  );

  it.effect(
    "competing lifecycle changes are Busy; a repeated request follows its own result",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake } = yield* served();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id });
        const boot = fake.holdNext("start");
        const { holdId } = yield* client.holdMachine({ id });
        const other = yield* client.holdMachine({ id });
        const input = { id, requestId: "resume", holdId };
        const accepted = yield* asking.startMachine(input);
        yield* boot.entered;
        expect(
          yield* Effect.flip(asking.stopMachine({ id, force: true }))
        ).toMatchObject({
          _tag: "Busy",
          operationId: accepted.id,
          next: "follow",
        });
        expect(yield* Effect.flip(asking.startMachine({ id }))).toMatchObject({
          _tag: "Busy",
        });
        expect(
          yield* Effect.flip(asking.resizeMachine({ id, ...doubled }))
        ).toMatchObject({ _tag: "Busy" });
        expect(yield* Effect.flip(asking.deleteMachine({ id }))).toMatchObject({
          _tag: "Busy",
        });
        expect(
          yield* Effect.flip(
            asking.stopMachine({ id, requestId: input.requestId })
          )
        ).toMatchObject({
          _tag: "Conflict",
        });
        yield* client.renewHold({ id, holdId });
        yield* boot.release;
        const completed = yield* client.startMachine(input);

        const stop = client.stopMachine({
          id,
          requestId: "displace",
          force: true,
        });

        yield* stop;
        expect(
          yield* Effect.flip(client.renewHold({ id, holdId }))
        ).toMatchObject({ _tag: "HoldLost" });
        expect(
          yield* Effect.flip(client.startMachine({ id, holdId: other.holdId }))
        ).toMatchObject({ _tag: "HoldLost" });
        expect(yield* client.startMachine(input)).toStrictEqual(completed);
        expect(
          yield* Effect.flip(
            client.startMachine({ ...input, holdId: other.holdId })
          )
        ).toMatchObject({ _tag: "Conflict" });
        const next = yield* client.holdMachine({ id });
        yield* stop;
        yield* client.renewHold({ id, holdId: next.holdId });
        expect(fake.machines.get(id)?.state).toBe("stopped");
        expect(
          yield* client.lookupRequest({ requestId: input.requestId })
        ).toStrictEqual(completed);
        expect(completed).toMatchObject({
          id: accepted.id,
          status: "succeeded",
          machine: { id, state: "running" },
        });
      })
  );

  it.effect(
    "visitors arriving during idle stop, before admission and during boot share one start",
    () =>
      Effect.gen(function* () {
        const { client, fake, store } = yield* served({
          idleStopSeconds: 1,
          recheck: Duration.millis(100),
        });

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const stopping = fake.holdNext("stop");
        const boot = fake.holdNext("start");

        const visit = (requestId: string) =>
          client.withMachine({ id, idleOnly: true, requestId }, (machine) =>
            Effect.succeed(machine.boots)
          );

        yield* stopping.entered;
        const delayed = yield* Latch.make();
        const resume = yield* Latch.make();
        const { submit, findCommand } = store;
        vi.spyOn(store, "submit").mockImplementationOnce((...args) =>
          Effect.andThen(
            delayed.open,
            Effect.andThen(resume.await, submit(...args))
          )
        );
        const follows = yield* Latch.make();
        vi.spyOn(store, "findCommand").mockImplementationOnce((operation) =>
          Effect.andThen(follows.open, findCommand(operation))
        );
        const first = yield* Effect.forkChild(visit("first"));
        yield* follows.await;
        yield* stopping.release;
        yield* delayed.await;

        const reserved = yield* Latch.make();
        const submitted = yield* Latch.make();
        vi.mocked(store.submit).mockImplementationOnce((...args) =>
          reserved.open.pipe(
            Effect.andThen(boot.entered),
            Effect.andThen(submit(...args)),
            Effect.ensuring(submitted.open)
          )
        );
        const racing = yield* Effect.forkChild(visit("racing"));
        yield* reserved.await;
        const winner = yield* Effect.forkChild(visit("winner"));
        yield* submitted.await;
        const late = yield* Effect.forkChild(visit("late"));
        expect(
          yield* client.lookupRequest({ requestId: "racing" })
        ).toMatchObject({ refused: { _tag: "Busy" } });
        yield* boot.release;
        const boots = yield* Fiber.join(winner);
        yield* resume.open;
        expect(yield* Fiber.join(first)).toBe(boots);
        expect(yield* Fiber.join(racing)).toBe(boots);
        expect(yield* Fiber.join(late)).toBe(boots);
        expect(
          yield* client.lookupRequest({ requestId: "first" })
        ).toMatchObject({
          refused: { _tag: "NotIdle" },
        });
        expect(
          fake.calls.filter((call) => call === `start ${id}`)
        ).toHaveLength(1);
      })
  );

  it.effect(
    "an explicit stop cancels idle wake even between the reservation and start",
    () =>
      Effect.gen(function* () {
        const { client, fake, crash, start, machine } = yield* served({
          idleStopSeconds: 1,
          recheck: Duration.millis(100),
        });

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        yield* eventually(
          machine(id),
          (m) => m.state === "stopped" && m.phase === "settled"
        );
        yield* crash;
        yield* start();
        const held = yield* client.holdMachine({ id });
        expect(held.idleStopped).toBe(true);
        expect(
          yield* Effect.flip(client.startMachine({ id, idleOnly: true }))
        ).toMatchObject({ _tag: "HoldLost" });
        yield* client.stopMachine({ id });
        const wake = { id, holdId: held.holdId, requestId: "visit" };
        expect(
          yield* Effect.flip(client.startMachine({ ...wake, idleOnly: true }))
        ).toMatchObject({ _tag: "NotIdle" });
        expect(yield* Effect.flip(client.startMachine(wake))).toMatchObject({
          _tag: "Conflict",
        });
        yield* client.releaseHold({ id, holdId: held.holdId });
        expect(
          yield* Effect.flip(
            client.withMachine({ id, idleOnly: true }, () =>
              Effect.die("entered a stopped machine")
            )
          )
        ).toMatchObject({ _tag: "WrongState", state: "stopped" });
        expect(fake.machines.get(id)?.state).toBe("stopped");
      })
  );

  it.effect(
    "interrupting a held wake leaves one accepted start recoverable by request ID",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake } = yield* served();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id });
        const requestId = "wake";
        const boot = fake.holdNext("start");

        const caller = yield* Effect.forkChild(
          asking.withMachine({ id, requestId }, () => Effect.void)
        );

        yield* boot.entered;
        yield* Fiber.interrupt(caller);
        expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
        const receipt = yield* client.lookupRequest({ requestId });
        expect(receipt).toMatchObject({ command: "start", status: "pending" });
        yield* boot.release;

        if ("id" in receipt) {
          expect(
            yield* client.followOperation({ id: receipt.id })
          ).toMatchObject({
            status: "succeeded",
            machine: { id, state: "running" },
          });
        }

        expect(
          fake.calls.filter((call) => call === `start ${id}`)
        ).toHaveLength(1);
        yield* client.stopMachine({ id });
      })
  );

  it.effect(
    "a reservation beats a passive stop lease, but a new holder must wait once the lease wins",
    () =>
      Effect.gen(function* () {
        const { client, fake, rests } = yield* served({
          recheck: Duration.millis(100),
        });

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id });
        const sweep = fake.holdNextObserve([id]);
        const stop = fake.holdNext("stop");
        turned(fake, id, "running");
        yield* sweep.entered;
        const { holdId } = yield* client.holdMachine({ id });
        const next = fake.holdNextObserve([id]);
        yield* sweep.release;
        yield* next.entered;
        yield* client.renewHold({ id, holdId });

        const drift = {
          state: "running",
          desired: "stopped",
          phase: "failed",
          error: { _tag: "WrongState", state: "running" },
        };

        expect(yield* client.getMachine({ id })).toMatchObject(drift);
        expect(yield* client.listMachines()).toMatchObject([drift]);
        expect(
          (yield* client.resizeMachine({ id, ...standard })).machine
        ).toMatchObject(drift);
        yield* next.release;
        yield* client.releaseHold({ id, holdId });
        yield* stop.entered;
        expect(
          yield* Effect.flip(client.stopMachine({ id, force: true }))
        ).toMatchObject({
          _tag: "Busy",
          next: "inspect",
        });
        expect(
          yield* Effect.flip(client.holdMachine({ id, viewer: true }))
        ).toMatchObject({ _tag: "Busy" });
        yield* stop.release;
        yield* rests(id);
        yield* client.holdMachine({ id });
      })
  );

  it.effect("a stop and start keep the same instance", () =>
    Effect.gen(function* () {
      const { client, row } = yield* served();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      const { instance } = yield* row(dev);

      const { machine: stopped } = yield* client.stopMachine({ id: dev });
      const { machine: started } = yield* client.startMachine({ id: dev });

      expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
      expect(at(started)).toStrictEqual(["running", "running", "settled"]);
      expect((yield* row(dev)).instance).toBe(instance);
    })
  );

  it.effect(
    "a step that fails on a made machine rests failed until a request tries again",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served({
          recheck: Duration.millis(50),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.failNext("start", new Internal({ message: "start refused" }));
        yield* Effect.flip(client.startMachine({ id: dev }));
        fake.calls.length = 0;
        yield* Effect.sleep(Duration.millis(200));

        const rested = yield* machine(dev);
        const whileRested = [...fake.calls];
        const { machine: retried } = yield* client.stopMachine({ id: dev });

        expect(refusal(rested)).toStrictEqual(["failed", "Internal"]);
        expect(whileRested).toStrictEqual([]);
        expect(refusal(retried)).toStrictEqual(["settled", undefined]);
      })
  );

  it.effect(
    "opening a session waits for a step in flight on the machine, and answers for the state it leaves",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake, url } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const { entered, release } = fake.holdNext("stop");

        yield* asking.stopMachine({ id: dev });
        yield* entered;

        const opening = yield* Effect.forkChild(
          Effect.flip(sessionAt(url, dev))
        );

        yield* pause;

        const early = opening.pollUnsafe();

        yield* release;

        const error = yield* Fiber.join(opening);

        expect(early).toBeUndefined();
        expect(error).toMatchObject({
          _tag: "WrongState",
          machine: dev,
          state: "stopped",
        });
        expect(fake.calls.at(-1)).toBe(`stop ${dev}`);
      })
  );

  it.effect(
    "labels go on a machine at its make, show on it, and pick it out of a list",
    () =>
      Effect.gen(function* () {
        const { client } = yield* served();
        const labels = { app: "web", env: "ci" };

        const { machine: made } = yield* client.createMachine({
          ...request,
          labels,
        });

        const {
          machine: { id: plain },
        } = yield* client.createMachine(request);

        const dev = made.id;
        expect(made.labels).toStrictEqual(labels);
        expect(yield* client.getMachine({ id: plain })).not.toHaveProperty(
          "labels"
        );
        {
          using reads = vi.spyOn(StatementSync.prototype, "all");
          expect(
            idsOf(yield* client.listMachines({ labels: { app: "web" } }))
          ).toStrictEqual([dev]);

          const rows = reads.mock.results.flatMap((result) =>
            result.type === "return" ? result.value : []
          );

          expect(
            rows.filter((row) => row["name"] === plain).length
          ).toBeLessThanOrEqual(1);
        }

        expect(
          idsOf(
            yield* client.listMachines({ labels: { env: "ci", app: "web" } })
          )
        ).toStrictEqual([dev]);
        expect(
          idsOf(yield* client.listMachines({ labels: { app: "none" } }))
        ).toStrictEqual([]);
        expect(idsOf(yield* client.listMachines())).toStrictEqual([dev, plain]);
      })
  );

  it.effect("a settled machine runs nothing by itself between rechecks", () =>
    Effect.gen(function* () {
      const { client, fake, machine } = yield* served();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      fake.calls.length = 0;
      fake.observed.length = 0;

      for (const held of fake.machines.values()) {
        held.state = "stopped";
      }

      yield* Effect.sleep(Duration.millis(200));

      expect(fake.observed).toStrictEqual([]);
      expect(fake.calls).toStrictEqual([]);
      expect(at(yield* machine(dev))).toStrictEqual([
        "stopped",
        "running",
        "failed",
      ]);
    })
  );

  it.effect(
    "a delete sent again after one failed shows no error while it retries",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, machine, rows } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.failNext("delete", new Internal({ message: "EBUSY" }));

        const failed = yield* Effect.flip(client.deleteMachine({ id: dev }));
        const retrying = fake.holdNext("delete");

        yield* asking.deleteMachine({ id: dev });
        yield* retrying.entered;

        const during = yield* machine(dev);

        yield* retrying.release;
        yield* eventually(rows, (left) => left.length === 0);

        expect(failed.message).toBe("EBUSY");
        expect([during.phase, during.error]).toStrictEqual([
          "deleting",
          undefined,
        ]);
        expect(fake.machines.size).toBe(0);
      })
  );

  it.effect(
    "a client that stops waiting doesn't stop the work, which carries on to rest",
    () =>
      Effect.gen(function* () {
        const { client, fake, rests } = yield* served();
        const { release, entered } = fake.holdNext("create");

        const requestId = "interrupted";

        const caller = yield* Effect.forkChild(
          client.createMachine({ ...request, requestId })
        );

        yield* entered;
        yield* Fiber.interrupt(caller);
        expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
        yield* release;

        const { id: dev } = (yield* client.listMachines())[0]!;
        const settled = yield* rests(dev);

        expect(at(settled)).toStrictEqual(["running", "running", "settled"]);
        expect(yield* client.lookupRequest({ requestId })).toMatchObject({
          status: "succeeded",
          machine: { id: dev, phase: "settled" },
        });
        expect(fake.calls).toContain(`exec ${dev}`);
      })
  );

  it.effect(
    "a machine its runtime stopped unasked rests failed saying so, is never started again by a recheck, and boots once a request starts it",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const {
          machine: { id: other },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        for (const held of fake.machines.values()) {
          held.state = "stopped";
        }

        const rested = yield* Effect.forEach([dev, other], (name) =>
          eventually(
            machine(name),
            ({ unasked, state }) =>
              unasked?.what === "stopped" && state !== "unknown"
          )
        );

        yield* Effect.sleep(Duration.millis(600));

        const still = yield* machine(dev);
        const grown = yield* client.resizeMachine({ id: other, ...doubled });
        expect(grown.machine).toMatchObject({
          state: "stopped",
          desired: "stopped",
          ...doubled,
        });
        const { machine: started } = yield* client.startMachine({ id: dev });

        expect(
          rested.map(({ state, desired, phase, error, unasked, boots }) => ({
            at: [state, desired, phase],
            error: error?._tag,
            stopped: error?._tag === "WrongState" ? error.state : undefined,
            unasked: unasked?.what,
            boots,
          }))
        ).toStrictEqual(
          [dev, other].map(() => ({
            at: ["stopped", "running", "failed"],
            error: "WrongState",
            stopped: "stopped",
            unasked: "stopped",
            boots: 1,
          }))
        );
        expect(at(still)).toStrictEqual(["stopped", "running", "failed"]);
        expect(at(started)).toStrictEqual(["running", "running", "settled"]);
        expect(started.boots).toBe(2);
        expect(started.error).toBeUndefined();
        expect(
          fake.calls.filter((call) => call.startsWith("start"))
        ).toStrictEqual([`start ${dev}`]);
      })
  );

  it.effect("a stop is asked for, so it records no change unasked", () =>
    Effect.gen(function* () {
      const { client, machine } = yield* served({
        hosts: [{ id: "fixed", as: "fixed" }],
        recheck: Duration.millis(200),
      });

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      yield* client.stopMachine({ id: dev });
      yield* Effect.sleep(Duration.millis(600));

      const stopped = yield* machine(dev);

      expect(stopped.phase).toBe("settled");
      expect(stopped.unasked).toBeUndefined();
      expect(stopped.error).toBeUndefined();
    })
  );

  it.effect(
    "when only the first VM in each sweep answers, a stop at the back of the batch is still detected",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served({
          runtime: { runtime: { observationLimit: 1 } },
          recheck: Duration.millis(100),
        });

        const first = (yield* client.createMachine(request)).machine.id;
        const last = (yield* client.createMachine(request)).machine.id;
        fake.observed.length = 0;
        turned(fake, last, "stopped");

        yield* eventually(rows, (found) =>
          found.some(
            (row) => row.name === last && row.unasked?.what === "stopped"
          )
        );
        expect(fake.observed.map((names) => names.toSorted())).toContainEqual(
          [first, last].toSorted()
        );
      })
  );

  it.effect(
    "a sweep's reading begun before a stop ended isn't acted on once the machine rests stopped",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const {
          machine: { id: other },
        } = yield* client.createMachine(request);

        const { entered, release } = fake.holdNextObserve([dev, other]);

        yield* entered;
        const { holdId } = yield* client.holdMachine({ id: dev });
        turned(fake, dev, "stopped");
        const stopped = yield* client.stopMachine({ id: dev });
        yield* client.releaseHold({ id: dev, holdId });
        fake.calls.length = 0;
        const fresh = fake.holdNextObserve([dev, other]);
        yield* release;
        yield* fresh.entered;
        yield* fresh.release;

        const current = yield* machine(dev);
        expect(current.boots).toBe(stopped.machine.boots);
        expect(fake.calls).toStrictEqual([]);
        expect(at(current)).toStrictEqual(["stopped", "stopped", "settled"]);
      })
  );

  it.effect(
    "a resize probe from a previous boot cannot authorize a change on the same settled machine",
    () =>
      Effect.gen(function* () {
        const { client, fake, asking } = yield* served();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const reading = fake.holdNextObserve([id]);

        const stale = yield* Effect.forkChild(
          Effect.flip(asking.resizeMachine({ id, ...doubled }))
        );

        yield* reading.entered;
        yield* client.stopMachine({ id });
        const wake = yield* client.startMachine({ id });
        yield* reading.release;

        expect(yield* Fiber.join(stale)).toMatchObject({ _tag: "Conflict" });
        expect(yield* client.getMachine({ id })).toStrictEqual(wake.machine);
      })
  );

  it.effect(
    "repair cannot power on a machine that stopped after the control plane sampled it",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake } = yield* served();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        fake.failNext("stop", new Internal({ message: "stop failed" }));
        expect(
          yield* Effect.flip(client.resizeMachine({ id, ...doubled }))
        ).toMatchObject({ _tag: "Internal" });
        const sampled = fake.holdNextObserve([id]);
        const repair = yield* asking.startMachine({ id });
        yield* sampled.entered;
        turned(fake, id, "stopped");
        yield* sampled.release;
        expect(
          yield* Effect.flip(client.followOperation({ id: repair.id }))
        ).toMatchObject({ _tag: "WrongState" });
        expect(fake.machines.get(id)?.state).toBe("stopped");
        expect((yield* client.startMachine({ id })).machine.boots).toBe(2);
      })
  );

  it.effect(
    "a delayed list cannot borrow readiness from the previous boot",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake } = yield* served();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        turned(fake, id, "stopped");
        const delayed = fake.holdNextObserve([id], "before");
        const listing = yield* Effect.forkChild(client.listMachines());
        yield* delayed.entered;
        const checking = fake.holdNext("exec");
        const wake = yield* asking.startMachine({ id });
        yield* checking.entered;
        yield* delayed.release;
        const listed = yield* Fiber.join(listing);
        yield* checking.release;
        yield* client.followOperation({ id: wake.id });
        expect(listed).toHaveLength(1);
        expect(listed[0]).not.toHaveProperty("startup");
      })
  );

  it.effect(
    "a stale running read cannot satisfy a new start, nor can power-on alone after losing the host",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, host } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const sweep = fake.holdNextObserve();
        yield* sweep.entered;
        const stale = fake.holdNextObserve();
        yield* stale.entered;
        turned(fake, id, "stopped");

        const checking = fake.holdNext("exec");
        const wake = yield* asking.startMachine({ id });
        yield* stale.release;
        yield* sweep.release;
        yield* checking.entered;
        expect(fake.machines.get(id)?.state).toBe("running");
        const verifying = fake.holdNext("exec");
        yield* restartedHost(host);
        yield* verifying.entered;
        expect((yield* client.getOperation({ id: wake.id })).status).toBe(
          "pending"
        );
        yield* verifying.release;
        expect(yield* client.followOperation({ id: wake.id })).toMatchObject({
          machine: { state: "running", boots: 2, startup: { _tag: "ready" } },
        });
      })
  );

  it.effect(
    "the RAM budget counts running machines and refuses with Capacity, a create leaving no VM behind",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({
          runtime: { runtime: { ramBudgetMib: 8192 } },
        });

        const {
          machine: { id: a },
        } = yield* client.createMachine(request);

        const {
          machine: { id: b },
        } = yield* client.createMachine(request);

        const requestId = "no-ram";

        const full = yield* Effect.flip(
          client.createMachine({ ...request, requestId })
        );

        expect(
          yield* Effect.flip(client.lookupRequest({ requestId }))
        ).toMatchObject({ _tag: "NotFound" });
        expect(yield* client.listMachines()).toHaveLength(2);
        const before = [...fake.machines.keys()];

        yield* client.stopMachine({ id: a });

        const {
          machine: { id: c },
        } = yield* client.createMachine(request);

        const restart = yield* Effect.flip(client.startMachine({ id: a }));

        expect(full._tag).toBe("Capacity");
        expect(full.message).toContain(
          "needs 4G of RAM, and none of the host's 8G budget is free"
        );
        expect(before).toStrictEqual([a, b]);
        expect(restart._tag).toBe("Capacity");
        expect([...fake.machines.keys()].toSorted()).toStrictEqual(
          [a, b, c].toSorted()
        );
      })
  );

  it.effect(
    "a failed delete retries at each recheck until it succeeds without rerunning beforeDelete",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows, dir } = yield* served({
          recheck: Duration.millis(400),
        });

        const deletes = () =>
          fake.calls.filter((call) => call.startsWith("delete"));

        const file = path.join(dir, "leave");

        const dev = yield* createHooked(client, {
          name: "web",
          beforeDelete: leaveHook(file, "delete"),
        });

        fake.failNext("delete", new Internal({ message: "EBUSY" }));
        fake.failNext("delete", new Internal({ message: "EBUSY" }));

        const sweep = fake.holdNextObserve();

        yield* sweep.entered;
        fake.calls.length = 0;

        const refused = yield* Effect.flip(client.deleteMachine({ id: dev }));

        yield* Effect.sleep(Duration.millis(200));

        const beforeRecheck = deletes();

        yield* sweep.release;
        yield* eventually(rows, (left) => left.length === 0);

        expect([refused._tag, refused.message]).toStrictEqual([
          "Internal",
          "EBUSY",
        ]);
        expect(beforeRecheck).toStrictEqual([`delete ${dev}`]);
        expect(yield* read(file)).toBe("delete:\n");
        expect(deletes()).toStrictEqual([
          `delete ${dev}`,
          `delete ${dev}`,
          `delete ${dev}`,
        ]);
      })
  );

  it.effect(
    "a delete waits for its offline host and removes the VM once it reconnects",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, host, rows } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host.dispose;

        expect(yield* asking.deleteMachine({ id: dev })).toMatchObject({
          status: "pending",
        });
        expect(fake.machines.has(dev)).toBe(true);

        yield* restartedHost(host);
        yield* eventually(rows, (left) => left.length === 0);

        expect(fake.machines.size).toBe(0);
      })
  );

  it.effect(
    "a stop on a host that is down is saved, and its wait reads on until the host is back and the machine stops",
    () =>
      Effect.gen(function* () {
        const { client, fake, host, machine } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host.dispose;

        const stop = yield* Effect.forkChild(client.stopMachine({ id: dev }));

        const waiting = yield* eventually(
          machine(dev),
          ({ desired }) => desired === "stopped"
        );

        yield* restartedHost(host);

        const { machine: stopped } = yield* Fiber.join(stop);

        expect([waiting.state, waiting.phase]).toStrictEqual([
          "unknown",
          "waiting",
        ]);
        expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(fake.calls).toContain(`stop ${dev}`);
      })
  );

  it.effect(
    "a settled machine reads waiting as soon as its host is down, and settled once it is back, with no recheck between",
    () =>
      Effect.gen(function* () {
        const { client, host, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host.dispose;

        const down = yield* machine(dev);
        const listed = yield* client.listMachines();

        yield* restartedHost(host);

        const back = yield* machine(dev);

        expect(at(down)).toStrictEqual(["unknown", "running", "waiting"]);
        expect(listed.map(at)).toStrictEqual([
          ["unknown", "running", "waiting"],
        ]);
        expect(at(back)).toStrictEqual(["running", "running", "settled"]);
      })
  );

  it.effect(
    "a request on a host that is down answers what it recorded, and a read shows waiting",
    () =>
      Effect.gen(function* () {
        const { asking, client, host, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host.dispose;

        const { machine: recorded } = yield* asking.stopMachine({ id: dev });
        const shown = yield* machine(dev);

        expect(at(recorded)).toStrictEqual(["unknown", "stopped", "observing"]);
        expect(at(shown)).toStrictEqual(["unknown", "stopped", "waiting"]);
      })
  );

  it.effect(
    "a step whose host goes down reads waiting, and is decided afresh when the host is back",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, host, machine, rests } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const stop = fake.holdNext("stop");

        const { id } = yield* asking.stopMachine({ id: dev });
        yield* stop.entered;
        unready(fake, dev);
        const held = client.getOperation({ id, holdSeconds: 1 });

        expect(yield* held).toMatchObject({
          status: "pending",
          machine: { phase: "stopping" },
        });
        turned(fake, dev, "running");
        yield* host.dispose;
        expect(yield* Effect.flip(held)).toMatchObject({
          _tag: "Unavailable",
          readOnly: true,
        });

        const down = yield* machine(dev);

        yield* restartedHost(host);

        expect(at(down)).toStrictEqual(["unknown", "stopped", "waiting"]);
        expect(at(yield* rests(dev))).toStrictEqual([
          "stopped",
          "stopped",
          "settled",
        ]);
      })
  );

  it.effect("a failed machine reads failed on a host that is down", () =>
    Effect.gen(function* () {
      const { client, fake, host, machine } = yield* served();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      fake.failNext("stop", new Internal({ message: "no stop" }));

      const refused = yield* Effect.flip(client.stopMachine({ id: dev }));

      yield* host.dispose;

      const down = yield* machine(dev);

      expect(refused._tag).toBe("Internal");
      expect(at(down)).toStrictEqual(["unknown", "stopped", "failed"]);
      expect(down.error?._tag).toBe("Internal");
    })
  );

  it.effect(
    "a failed create reads missing and failed on a host that is down",
    () =>
      Effect.gen(function* () {
        const { client, fake, host, machine } = yield* served();

        fake.failNext("create", new Internal({ message: "no disk" }));

        const dev = failedId(yield* Effect.flip(client.createMachine(request)));
        yield* host.dispose;

        const down = yield* machine(dev);

        expect(at(down)).toStrictEqual(["missing", "running", "failed"]);
        expect(down.error?._tag).toBe("Internal");
      })
  );

  it.effect(
    "the host's capacity counts running machines and one a step is booting, for cpu too",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake } = yield* served({
          runtime: { runtime: { ramBudgetMib: 16_384 } },
        });

        const {
          machine: { id: a },
        } = yield* client.createMachine(request);

        yield* client.createMachine(request);
        yield* client.stopMachine({ id: a });

        const idle = yield* client.getCapacity();
        const { entered, release } = fake.holdNext("create");

        yield* asking.createMachine({ ...request, ...doubled });
        yield* entered;

        const booting = yield* client.getCapacity();

        const full = yield* Effect.flip(
          client.createMachine({ ...request, ...doubled })
        );

        yield* release;

        expect(idle.usage).toStrictEqual([
          { host: "smolvm", resource: "cpu", used: 2 },
          { host: "smolvm", resource: "memoryMiB", limit: 16_384, used: 4096 },
        ]);
        expect(booting.usage).toStrictEqual([
          { host: "smolvm", resource: "cpu", used: 6 },
          {
            host: "smolvm",
            resource: "memoryMiB",
            limit: 16_384,
            used: 12_288,
          },
        ]);
        expect(full._tag).toBe("Capacity");
        expect(full.message).toContain(
          "needs 8G of RAM, and 4G of the host's 16G budget is free"
        );
      })
  );

  it.effect(
    "the RAM budget counts a machine the runtime can't read as running",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({
          runtime: { runtime: { ramBudgetMib: 8192 } },
        });

        const {
          machine: { id: a },
        } = yield* client.createMachine(request);

        unready(fake, a);

        const full = yield* Effect.flip(
          client.createMachine({ ...request, ...doubled })
        );

        expect(full._tag).toBe("Capacity");
        expect(full.message).toContain(
          "needs 8G of RAM, and 4G of the host's 8G budget is free"
        );
      })
  );

  it.effect(
    "of two concurrent creates that each fit only alone, exactly one passes",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({
          runtime: { runtime: { ramBudgetMib: 6144 } },
        });

        const { release, entered } = fake.holdNext("admit");

        const creates = yield* Effect.forEach([1, 2], () =>
          Effect.forkChild(Effect.result(client.createMachine(request)))
        );

        yield* entered;
        yield* pause;

        const admitsWhileHeld = fake.calls.filter((call) =>
          call.startsWith("admit")
        ).length;

        yield* release;

        const ended = yield* Effect.forEach(creates, Fiber.join);

        const refused = ended
          .filter(Result.isFailure)
          .map(({ failure }) => failure._tag);

        expect(admitsWhileHeld).toBe(1);
        expect(ended.filter(Result.isSuccess)).toHaveLength(1);
        expect(refused).toStrictEqual(["Capacity"]);
        expect(fake.machines.size).toBe(1);
      })
  );

  it.effect(
    "of two concurrent starts that each fit only alone, exactly one passes",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({
          runtime: { runtime: { ramBudgetMib: 6144 } },
        });

        const {
          machine: { id: x },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: x });

        const {
          machine: { id: y },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: y });

        const { release, entered } = fake.holdNext("admit");

        fake.calls.length = 0;

        const starts = yield* Effect.forEach([x, y], (id) =>
          Effect.forkChild(Effect.result(client.startMachine({ id })))
        );

        yield* entered;
        yield* pause;

        const admitsWhileHeld = fake.calls.filter((call) =>
          call.startsWith("admit")
        ).length;

        yield* release;

        const ended = yield* Effect.forEach(starts, Fiber.join);

        const refused = ended
          .filter(Result.isFailure)
          .map(({ failure }) => failure._tag);

        expect(admitsWhileHeld).toBe(1);
        expect(ended.filter(Result.isSuccess)).toHaveLength(1);
        expect(refused).toStrictEqual(["Capacity"]);
      })
  );

  it.effect(
    "a reservation during resize preflight protects a stopped disk until forced growth",
    () =>
      Effect.gen(function* () {
        const { client, fake, row } = yield* served({
          recheck: Duration.millis(100),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.calls.length = 0;

        const grow = { id: dev, ...doubled };
        const measurement = fake.holdNext("sizes");

        const pending = yield* Effect.forkChild(
          Effect.flip(client.resizeMachine(grow))
        );

        yield* measurement.entered;
        const { holdId } = yield* client.holdMachine({ id: dev });
        const sweep = fake.holdNextObserve([dev]);
        yield* sweep.entered;
        const fresh = fake.holdNextObserve([dev]);
        yield* sweep.release;
        yield* fresh.entered;
        yield* fresh.release;
        yield* measurement.release;
        expect(yield* Fiber.join(pending)).toMatchObject({ _tag: "Held" });
        yield* client.renewHold({ id: dev, holdId });

        const { machine: resized } = yield* client.resizeMachine({
          ...grow,
          force: true,
        });

        expect(
          yield* Effect.flip(client.renewHold({ id: dev, holdId }))
        ).toMatchObject({ _tag: "HoldLost" });

        expect(sizesOf(resized)).toStrictEqual([4, 8192, 80]);
        expect(at(resized)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(sizesOf(yield* row(dev))).toStrictEqual([4, 8192, 80]);
        expect(fake.calls.some((call) => call.startsWith("admit"))).toBe(false);
      })
  );

  it.effect(
    "equal resize preserves an unrelated failure and a shrink never changes the machine",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine, row } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine({
          ...request,
          ...doubled,
        });

        turned(fake, dev, "stopped");
        const idle = yield* client.resizeMachine({ id: dev, ...doubled });
        expect(idle.machine).toMatchObject({
          state: "stopped",
          desired: "running",
          phase: "failed",
          error: { _tag: "WrongState" },
        });
        yield* client.stopMachine({ id: dev });
        fake.failNext("start", new Internal({ message: "start refused" }));
        yield* Effect.flip(client.startMachine({ id: dev }));

        const failed = yield* machine(dev);
        const before = yield* row(dev);
        const same = yield* client.resizeMachine({ id: dev, ...doubled });
        expect(same.machine).toStrictEqual(failed);

        fake.calls.length = 0;

        const refusals = yield* Effect.forEach([1, 2], () =>
          Effect.flip(client.resizeMachine({ id: dev, ...standard }))
        );

        expect(refusal(failed)).toStrictEqual(["failed", "Internal"]);
        expect(failed.state).toBe("stopped");
        expect(refusals.map(({ _tag }) => _tag)).toStrictEqual([
          "Unsizable",
          "Unsizable",
        ]);
        expect(yield* row(dev)).toStrictEqual(before);
        expect(
          fake.calls.filter((call) => call.startsWith("resize"))
        ).toStrictEqual([]);
      })
  );

  it.effect(
    "a running machine's resize stops it, resizes it and starts it again, admitted at its new RAM",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({
          runtime: { runtime: { ramBudgetMib: 12_288 } },
        });

        yield* client.createMachine(request);

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        const { machine: resized } = yield* client.resizeMachine({
          id: dev,
          ...doubled,
        });

        const activation = fake.activations.at(-1);

        expect(sizesOf(resized)).toStrictEqual([4, 8192, 80]);
        expect(at(resized)).toStrictEqual(["running", "running", "settled"]);
        expect(
          fake.calls.filter((call) =>
            ["stop", "resize", "admit", "start"].includes(
              call.split(" ")[0] ?? ""
            )
          )
        ).toStrictEqual([
          `stop ${dev}`,
          `resize ${dev}`,
          `admit ${dev}`,
          `start ${dev}`,
        ]);
        expect([
          activation?.action,
          activation?.machine.memoryMiB,
        ]).toStrictEqual(["startMachine", 8192]);
      })
  );

  it.effect(
    "a resize that fails part way keeps the sizes the runtime gave",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.giveOnlyRamThenFailNextResize(
          new Internal({ message: "smolvm resize: no CPUs" })
        );

        const failed = yield* Effect.flip(
          client.resizeMachine({ id: dev, ...doubled })
        );

        const shown = yield* machine(dev);

        expect([failed._tag, failed.message]).toStrictEqual([
          "Internal",
          "smolvm resize: no CPUs",
        ]);
        expect(sizesOf(shown)).toStrictEqual([2, 8192, 80]);
        expect(refusal(shown)).toStrictEqual(["failed", "Internal"]);
      })
  );

  it.effect(
    "a resize the runtime refuses leaves the old sizes and reports why",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const refused = new Unsizable({
          message: "this host takes no 8G of RAM",
        });

        yield* client.stopMachine({ id: dev });
        fake.failNext("resize", refused);

        const resized = yield* Effect.flip(
          client.resizeMachine({ id: dev, ...doubled })
        );

        expect(resized).toMatchObject({
          _tag: "Unsizable",
          message: refused.message,
        });
        expect(sizesOf(yield* machine(dev))).toStrictEqual([2, 4096, 80]);
        expect(refusal(yield* machine(dev))).toStrictEqual([
          "failed",
          "Unsizable",
        ]);
      })
  );

  it.effect(
    "a host that restarts during a resize leaves the sizes the runtime gave for the control plane to read",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, host, machine } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });

        const { entered } = fake.holdNext("resize");

        yield* asking.resizeMachine({ id: dev, ...doubled });
        yield* entered;
        fake.resizedTo(dev, { cpu: 2, memoryMiB: 8192, diskGiB: 80 });

        yield* restartedHost(host);

        const shown = yield* eventually(
          machine(dev),
          ({ phase, memoryMiB }) => phase === "failed" && memoryMiB === 8192
        );

        expect(sizesOf(shown)).toStrictEqual([2, 8192, 80]);
      })
  );

  it.effect(
    "matching sizes alone after a lost resize never authorize a restart",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, host } = yield* served();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const { entered } = fake.holdNext("resize");
        const operation = yield* asking.resizeMachine({ id, ...doubled });
        yield* entered;
        fake.resizedTo(id, doubled);
        yield* restartedHost(host);

        const result = yield* eventually(
          client.getOperation({ id: operation.id }),
          ({ status }) => status !== "pending"
        );

        expect(result).toMatchObject({ status: "failed", machine: doubled });
        expect(fake.machines.get(id)?.state).toBe("stopped");
      })
  );

  it.effect(
    "an unconfirmed resize holds its RAM through preparation and a lost start report",
    () =>
      Effect.gen(function* () {
        const { dev, client, asking, fake, machine, restarted } =
          yield* lostResize();

        const preparing = fake.holdNext("exec");
        const start = yield* asking.startMachine({ id: dev });
        yield* preparing.entered;
        const before = yield* machine(dev);
        const attempt = yield* Effect.result(client.createMachine(request));
        const recovering = fake.holdNext("sizes");
        yield* restartedHost(restarted);
        yield* recovering.entered;
        const charged = yield* client.getCapacity();
        yield* recovering.release;
        const ready = yield* client.followOperation({ id: start.id });
        expect(before).toMatchObject({
          state: "running",
          phase: "starting",
          memoryMiB: 4096,
        });
        expect(charged.usage).toContainEqual({
          host: "smolvm",
          resource: "memoryMiB",
          limit: 8192,
          used: 8192,
        });
        expect(ready).toMatchObject({
          machine: { state: "running", phase: "settled", memoryMiB: 8192 },
        });
        expect(attempt).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "Capacity" },
        });
      })
  );

  it.effect(
    "a start after a lost resize needs readable sizes and room for the actual RAM",
    () =>
      Effect.gen(function* () {
        const { dev, client, fake, machine } = yield* lostResize();
        fake.failNext(
          "sizes",
          new Internal({ message: "status still unreadable" })
        );
        expect(
          yield* Effect.flip(client.startMachine({ id: dev }))
        ).toMatchObject({
          _tag: "Internal",
          message: "status still unreadable",
        });
        expect(fake.machines.get(dev)?.state).toBe("stopped");
        yield* client.createMachine(request);
        expect(
          yield* Effect.flip(client.startMachine({ id: dev }))
        ).toMatchObject({ _tag: "Capacity" });
        expect(sizesOf(yield* machine(dev))).toStrictEqual([4, 8192, 149]);
      })
  );

  it.effect(
    "a lost Tart grow still needs disk evidence after start recovery and a control plane restart",
    () =>
      Effect.gen(function* () {
        const {
          dev: id,
          asking,
          client,
          fake,
          grown,
          restarted,
          crash,
          start,
        } = yield* lostResize("tart");

        const preparing = fake.holdNext("exec");
        const wake = yield* asking.startMachine({ id });
        yield* preparing.entered;
        yield* restartedHost(restarted);
        const started = yield* client.followOperation({ id: wake.id });
        expect(started).toMatchObject({
          machine: { state: "running", ...doubled },
        });
        yield* crash;
        const second = yield* start();
        const back = yield* clientOf(second.url);
        const { holdId } = yield* back.holdMachine({ id });

        const old = {
          id,
          ...doubled,
          force: true,
          requestId: "apparent-equality",
        };

        const unknown = yield* Effect.flip(back.resizeMachine(old));
        expect(unknown).toMatchObject({
          _tag: "CheckFailed",
          action: "resizeMachine",
        });
        expect(unknown.operationId).toBeUndefined();
        yield* back.renewHold({ id, holdId });
        yield* back.releaseHold({ id, holdId });
        yield* back.stopMachine({ id });
        fake.resizedTo(id, grown);
        expect((yield* back.startMachine({ id })).machine).toMatchObject(grown);
        fake.resizedTo(id, { cpu: grown.cpu, memoryMiB: grown.memoryMiB });
        const same = yield* back.resizeMachine({ id, ...grown });
        expect(same).toMatchObject({
          status: "succeeded",
          machine: { ...grown, state: "running" },
        });
        expect(yield* Effect.flip(back.resizeMachine(old))).toStrictEqual(
          unknown
        );
      })
  );

  it.effect(
    "an unconfirmed resize never lets a later request shrink the disk",
    () =>
      Effect.gen(function* () {
        const { dev, client, machine, shown } = yield* lostResize();
        expect(sizesOf(shown)).toStrictEqual([2, 4096, 80]);
        expect(
          yield* Effect.flip(client.resizeMachine({ id: dev, ...doubled }))
        ).toMatchObject({ _tag: "Unsizable" });
        expect((yield* machine(dev)).diskGiB).toBe(149);
      })
  );

  it.effect(
    "a resize whose caller leaves still finishes, and records its sizes",
    () =>
      Effect.gen(function* () {
        const { client, fake, row } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });

        const { release, entered } = fake.holdNext("resize");

        const resize = yield* Effect.forkChild(
          client.resizeMachine({ id: dev, ...doubled })
        );

        yield* entered;
        yield* Fiber.interrupt(resize);
        yield* release;

        const found = yield* eventually(row(dev), ({ cpu }) => cpu === 4);

        expect(sizesOf(found)).toStrictEqual([4, 8192, 80]);
      })
  );

  it.effect("a copy whose guest cannot be reached is undone", () =>
    Effect.gen(function* () {
      const { client, fake, row } = yield* served();

      fake.failNext("exec", new Internal({ message: "guest unavailable" }));

      const error = yield* Effect.flip(client.createMachine(request));
      const box = failedId(error);

      const undone = yield* row(box);

      expect(error).toMatchObject({
        _tag: "GuestUnavailable",
        reason: "transport",
      });
      expect(undone).toMatchObject({
        state: "undone",
        error: { _tag: "GuestUnavailable", reason: "transport" },
      });
      expect(fake.machines.has(box)).toBe(false);
    })
  );
});
