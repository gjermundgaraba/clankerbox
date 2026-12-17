import { createServer as createHttpServer } from "node:https";
import { createServer } from "node:net";
import type { Server } from "node:net";
import path from "node:path";

import type { MachineState } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { suitePorts } from "@gjermundgaraba/clankerbox-host/testing";
import { Capacity, Internal, Unsizable } from "@gjermundgaraba/clankerbox-sdk";
import type { Machine, Setup } from "@gjermundgaraba/clankerbox-sdk";
import {
  read,
  scratch,
  stat,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { operatorKey } from "@gjermundgaraba/clankerbox-sdk/testing/keys";
import { testTls } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { Duration, Effect, Exit, Fiber, Option, Result, Scope } from "effect";
import { expect } from "vite-plus/test";

import { standard, doubled } from "./resources.ts";
import {
  at,
  clientOf,
  eventually,
  hostKeySetup,
  pause,
  request,
  seed,
  restartedHost,
  withClient,
  web,
} from "./support.ts";

const theirs =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITheirKeyForTests clankerbox-theirs";

const installsStart = {
  script: [
    "#!/bin/sh",
    'mkdir -p "$CLANKERBOX_ROOT/etc/clankerbox" "$CLANKERBOX_ROOT/etc/ssh"',
    'printf "#!/bin/sh\\necho start >>\\"\\$CLANKERBOX_ROOT/starts\\"\\n" >"$CLANKERBOX_ROOT/etc/clankerbox/start"',
    'chmod 755 "$CLANKERBOX_ROOT/etc/clankerbox/start"',
    ': >"$CLANKERBOX_ROOT/etc/ssh/ssh_host_ed25519_key"',
    'echo "ssh-ed25519 AAAAimage root@image" >"$CLANKERBOX_ROOT/etc/ssh/ssh_host_ed25519_key.pub"',
    "echo set up",
  ].join("\n"),
  timeoutSeconds: 30,
};

const leftIn = (dir: string) => path.join(dir, "left");

const installsLeaveHooks = (dir: string, then = "") => ({
  script: [
    "#!/bin/sh",
    'mkdir -p "$CLANKERBOX_ROOT/etc/clankerbox"',
    ...["stop", "delete"].flatMap((hook) => [
      `printf '#!/bin/sh\\necho %s >>"%s"\\n${then}\\n' ${hook} "${leftIn(dir)}" >"$CLANKERBOX_ROOT/etc/clankerbox/${hook}"`,
      `chmod 755 "$CLANKERBOX_ROOT/etc/clankerbox/${hook}"`,
    ]),
  ].join("\n"),
  timeoutSeconds: 30,
});

const hooksRun = (dir: string) =>
  Effect.map(
    Effect.orElseSucceed(read(leftIn(dir)), () => ""),
    (text) => text.split("\n").filter((line) => line !== "")
  );

const portsOfHere = suitePorts.serverMachines;

const heldElsewhere = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<Server>((resume) => {
      const server = createServer();

      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.callback<undefined>((resume) => {
        server.close(() => {
          resume(Effect.undefined);
        });
      })
  );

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
  setup,
  ...options
}: NonNullable<Parameters<typeof withClient>[0]> & {
  readonly setup?: Setup;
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
      ...(setup === undefined ? {} : { setup }),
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

const lostResize = Effect.gen(function* () {
  const { asking, client, fake, host, machine } = yield* served({
    runtime: { runtime: { ramBudgetMib: 8192 } },
  });

  const {
    machine: { id: dev },
  } = yield* client.createMachine(request);

  yield* client.stopMachine({ id: dev });

  const { entered } = fake.holdNext("resize");

  yield* asking.resizeMachine({ id: dev, ...doubled });
  yield* entered;
  fake.resizedTo(dev, { ...doubled, diskGiB: 149 });
  fake.failNext("sizes", new Internal({ message: "status failed" }));

  const restarted = yield* restartedHost(host);

  const shown = yield* eventually(
    machine(dev),
    ({ phase }) => phase === "failed"
  );

  return { dev, client, asking, fake, machine, shown, restarted };
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a create from a snapshot runs no setup, then preparation, and answers once the machine runs as asked",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({ setup: installsStart });

        const { machine: made } = yield* client.createMachine(request);

        const root = fake.root(made.id) ?? "";

        expect(made).toMatchObject({
          runtime: "smolvm",
          origin: { type: "snapshot", name: "web" },
          state: "running",
          desired: "running",
          phase: "settled",
          ssh: { host: "127.0.0.1" },
        });
        expect(made.error).toBeUndefined();
        expect(made.hostKey).toMatch(/^ssh-ed25519 AAAA[0-9a-f]+$/u);
        expect(
          yield* read(path.join(root, "var/lib/clankerbox/machine-id"))
        ).toBe(`${made.id}\n`);
        expect(yield* read(path.join(root, "starts"))).toBe("start\n");
        expect(fake.calls).toStrictEqual([
          `admit ${made.id}`,
          `create ${made.id}`,
          `exec ${made.id}`,
          `exec ${made.id}`,
          `exec ${made.id}`,
        ]);
      })
  );

  for (const as of ["smolvm", "tart"] as const) {
    it.effect(
      `a ${as} machine runs its guest's hook before each stop and delete, and a snapshot builder runs none`,
      () =>
        Effect.gen(function* () {
          const dir = yield* scratch;

          const { client } = yield* served({
            setup: installsLeaveHooks(dir),
            hosts: [{ id: as, as }],
          });

          const afterBuild = yield* hooksRun(dir);

          const {
            machine: { id: dev },
          } = yield* client.createMachine(request);

          yield* client.stopMachine({ id: dev });
          yield* client.startMachine({ id: dev });
          yield* client.deleteMachine({ id: dev });

          expect(afterBuild).toStrictEqual([]);
          expect(yield* hooksRun(dir)).toStrictEqual(["stop", "delete"]);
        })
    );
  }

  it.effect(
    "a guest's hook is cut short at the control plane's hookTimeout, and its stop goes on",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;

        const { client, fake } = yield* served({
          setup: installsLeaveHooks(dir, "exec sleep 60"),
          hookTimeoutSeconds: 1,
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const { machine: stopped } = yield* client.stopMachine({ id: dev });

        expect(stopped).toMatchObject({ state: "stopped", phase: "settled" });
        expect(fake.machines.get(dev)?.state).toBe("stopped");
        expect(yield* hooksRun(dir)).toStrictEqual(["stop"]);
      })
  );

  it.effect(
    "the undo of a copy whose make fails before it takes its identity runs no hook, as its guest is still its source",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;

        const { client, fake, row } = yield* served({
          setup: installsLeaveHooks(dir),
        });

        fake.failNext("exec", new Internal({ message: "agent gone" }));
        const dev = failedId(yield* Effect.flip(client.createMachine(request)));
        yield* eventually(row(dev), ({ state }) => state === "undone");

        expect(fake.calls.slice(-2)).toStrictEqual([
          `exec ${dev}`,
          `delete ${dev}`,
        ]);
        expect(yield* hooksRun(dir)).toStrictEqual([]);
      })
  );

  it.effect(
    "the undo of a copy whose start hook fails after it takes its identity runs the guest's delete hook",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const startFails = path.join(dir, "start-fails");
        const hooks = installsLeaveHooks(dir);

        const { client, fake, row } = yield* served({
          setup: {
            ...hooks,
            script: [
              hooks.script,
              `printf '#!/bin/sh\\ntest ! -e "%s"\\n' "${startFails}" >"$CLANKERBOX_ROOT/etc/clankerbox/start"`,
              'chmod 755 "$CLANKERBOX_ROOT/etc/clankerbox/start"',
            ].join("\n"),
          },
        });

        yield* write(startFails, "");
        const dev = failedId(yield* Effect.flip(client.createMachine(request)));
        yield* eventually(row(dev), ({ state }) => state === "undone");

        expect(fake.calls.slice(-2)).toStrictEqual([
          `exec ${dev}`,
          `delete ${dev}`,
        ]);
        expect(yield* hooksRun(dir)).toStrictEqual(["delete"]);
      })
  );

  it.effect(
    "a start of a machine that already runs prepares it again, admitting nothing",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({ setup: installsStart });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        const { machine: started } = yield* client.startMachine({ id: dev });

        expect(at(started)).toStrictEqual(["running", "running", "settled"]);
        expect(fake.calls).toStrictEqual([
          `sizes ${dev}`,
          `start ${dev}`,
          `exec ${dev}`,
          `exec ${dev}`,
        ]);
        expect(yield* read(path.join(fake.root(dev) ?? "", "starts"))).toBe(
          "start\nstart\n"
        );
      })
  );

  it.effect(
    "stop, start and delete run the runtime's calls in turn, start preparing again",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        const { machine: stopped } = yield* client.stopMachine({ id: dev });
        const { machine: started } = yield* client.startMachine({ id: dev });

        yield* client.deleteMachine({ id: dev });

        expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(at(started)).toStrictEqual(["running", "running", "settled"]);
        expect(fake.calls).toStrictEqual([
          `exec ${dev}`,
          `stop ${dev}`,
          `sizes ${dev}`,
          `admit ${dev}`,
          `start ${dev}`,
          `exec ${dev}`,
          `exec ${dev}`,
          `exec ${dev}`,
          `delete ${dev}`,
        ]);
        expect(yield* rows).toStrictEqual([]);
        expect(fake.machines.size).toBe(0);
      })
  );

  it.effect("a stop of a machine that is already stopped calls nothing", () =>
    Effect.gen(function* () {
      const { client, fake } = yield* served();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      yield* client.stopMachine({ id: dev });
      fake.calls.length = 0;

      const { machine: again } = yield* client.stopMachine({ id: dev });

      expect(at(again)).toStrictEqual(["stopped", "stopped", "settled"]);
      expect(fake.calls).toStrictEqual([]);
    })
  );

  it.effect("a machine's state is read from the runtime every time", () =>
    Effect.gen(function* () {
      const { client, fake, machine } = yield* served();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      fake.machines.clear();

      const got = yield* machine(dev);
      const listed = yield* client.listMachines();

      expect(got.state).toBe("missing");
      expect(listed.map(({ id, state }) => [id, state])).toStrictEqual([
        [dev, "missing"],
      ]);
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
    "a stop sent while the runtime can't read the machine waits, sending nothing, and the first recheck that reads it stops it",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        unready(fake, dev);
        fake.calls.length = 0;

        const stop = yield* Effect.forkChild(client.stopMachine({ id: dev }));

        const unread = yield* eventually(
          machine(dev),
          ({ phase, desired }) => phase === "waiting" && desired === "stopped"
        );

        yield* Effect.sleep(Duration.millis(300));

        const whileUnread = [...fake.calls];

        turned(fake, dev, "running");

        const { machine: stopped } = yield* Fiber.join(stop);

        expect(at(unread)).toStrictEqual(["unknown", "stopped", "waiting"]);
        expect(whileUnread).toStrictEqual([]);
        expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(fake.calls).toStrictEqual([`exec ${dev}`, `stop ${dev}`]);
      })
  );

  it.effect(
    "a create whose machine can't be read after its make reads waiting, and the recheck that reads it settles it",
    () =>
      Effect.gen(function* () {
        const { asking, fake, machine, rests } = yield* served({
          setup: installsStart,
          recheck: Duration.millis(200),
        });

        const keys = fake.holdNext("exec");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* keys.entered;
        unready(fake, dev);
        yield* keys.release;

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
    "a machine shows an SSH login, as the runtime's user at its row's endpoint, only while it has a host key on record and runs",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine, row } = yield* served({
          setup: installsStart,
        });

        yield* seed(client, { ...web, name: "plain" });

        const { machine: plain } = yield* client.createMachine({
          ...request,
          snapshot: "plain",
        });

        const { machine: made } = yield* client.createMachine(request);
        const { machine: stopped } = yield* client.stopMachine({ id: made.id });

        fake.machines.clear();

        const missing = yield* machine(made.id);
        const { endpoint } = yield* row(made.id);

        expect(endpoint?.host).toBe("127.0.0.1");
        expect(made.ssh).toStrictEqual({ user: "admin", ...endpoint });
        expect(made.hostKey).toBeDefined();
        expect(
          [plain, stopped, missing].map(({ state, ssh }) => [state, ssh])
        ).toStrictEqual([
          ["running", undefined],
          ["stopped", undefined],
          ["missing", undefined],
        ]);
        expect(plain.hostKey).toBeUndefined();
        expect((yield* row(plain.id)).endpoint?.host).toBe("127.0.0.1");
      })
  );

  it.effect(
    "a machine whose host can't be read shows its SSH login while it rests asked to run, and none once asked to stop or lost",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({ setup: installsStart });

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
          listed.map(({ id, state, phase, ssh }) => [id, state, phase, ssh])
        ).toStrictEqual([
          [gone, "unknown", "waiting", undefined],
          [made.id, "unknown", "waiting", made.ssh],
          [idle, "unknown", "waiting", undefined],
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
        const { client, fake } = yield* served();

        fake.failNext("admit", new Capacity({ message: "no room" }));
        const dev = failedId(yield* Effect.flip(client.createMachine(request)));

        const answers = yield* Effect.forEach(
          [
            Effect.asVoid(client.startMachine({ id: dev })),
            Effect.asVoid(client.stopMachine({ id: dev })),
            Effect.asVoid(client.execMachine({ id: dev, argv: ["true"] })),
            Effect.asVoid(client.resizeMachine({ id: dev, ...doubled })),
          ],
          (asked) =>
            Effect.map(Effect.flip(asked), ({ _tag, message }) => [
              _tag,
              message,
            ])
        );

        const [listed] = yield* client.listMachines();

        const why = [
          "NotFound",
          `machine ${dev}'s create failed, so there is no machine ${dev}: no room; delete it, or create it again`,
        ];

        expect(listed).toMatchObject({
          phase: "failed",
          error: { message: "no room" },
        });
        expect(answers).toStrictEqual(Array.from({ length: 4 }, () => why));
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
          scope: { resource: "machine", name: dev },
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

        const stopFailed = yield* Effect.flip(client.stopMachine({ id: dev }));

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

        expect(yield* client.deleteMachine({ id: "gone" })).toBe("absent");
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
        const input = { id, requestId: "resume" };
        const accepted = yield* asking.startMachine(input);
        yield* boot.entered;
        expect(yield* Effect.flip(asking.stopMachine({ id }))).toMatchObject({
          _tag: "Busy",
          operationId: accepted.id,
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
        expect(yield* Effect.flip(asking.stopMachine(input))).toMatchObject({
          _tag: "Conflict",
        });
        yield* boot.release;
        const completed = yield* client.startMachine(input);
        yield* client.stopMachine({ id });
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
    "exec runs a command in the machine through its host, as the user named, with its env and stdin",
    () =>
      Effect.gen(function* () {
        const { client } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.execMachine({ id: dev, argv: ["useradd", "user"] });

        const executed = yield* client.execMachine({
          id: dev,
          argv: [
            "/bin/sh",
            "-c",
            'printf "%s %s %s" "$CLANKERBOX_USER" "$TOKEN" "$(cat)"',
          ],
          user: "user",
          env: { TOKEN: "t-1" },
          stdin: "secret",
        });

        expect(executed).toStrictEqual({
          exitCode: 0,
          output: "user t-1 secret",
          truncated: false,
        });
      })
  );

  it.effect(
    "exec waits for a step in flight on the machine, and answers for the state it leaves",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const { entered, release } = fake.holdNext("stop");

        yield* asking.stopMachine({ id: dev });
        yield* entered;

        const executing = yield* Effect.forkChild(
          Effect.flip(client.execMachine({ id: dev, argv: ["true"] }))
        );

        yield* pause;

        const early = executing.pollUnsafe();

        yield* release;

        const error = yield* Fiber.join(executing);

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
    "exec in a machine being made is NotMade at once, and in none NotFound",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake } = yield* served();
        const { entered, release } = fake.holdNext("create");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* entered;

        const making = yield* Effect.flip(
          client.execMachine({ id: dev, argv: ["true"] })
        );

        const none = yield* Effect.flip(
          client.execMachine({ id: "other", argv: ["true"] })
        );

        const calls = [...fake.calls];

        yield* release;

        expect(making._tag).toBe("NotMade");
        expect(none._tag).toBe("NotFound");
        expect(calls).toStrictEqual([`admit ${dev}`, `create ${dev}`]);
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
        expect(
          idsOf(yield* client.listMachines({ labels: { app: "web" } }))
        ).toStrictEqual([dev]);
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
        "settled",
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

        const caller = yield* Effect.forkChild(client.createMachine(request));

        yield* entered;
        const dev = (yield* client.listMachines())[0]!.id;
        yield* Fiber.interrupt(caller);
        yield* release;

        const settled = yield* rests(dev);

        expect(at(settled)).toStrictEqual(["running", "running", "settled"]);
        expect(fake.calls).toContain(`exec ${dev}`);
      })
  );

  it.effect(
    "the server's authorized keys go to a clone's login user, beside the keys its build left there",
    () =>
      Effect.gen(function* () {
        const keys = path.join("home", "admin", ".ssh", "authorized_keys");

        const { client, fake } = yield* served({
          setup: {
            script: [
              installsStart.script,
              hostKeySetup,
              'mkdir -p "$CLANKERBOX_ROOT/home/admin/.ssh"',
              `printf "${theirs}" >"$CLANKERBOX_ROOT/${keys}"`,
            ].join("\n"),
          },
        });

        yield* seed(client, {
          ...web,
          name: "fresh",
          setup: { script: `#!/bin/sh\n${hostKeySetup}` },
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const {
          machine: { id: freshId },
        } = yield* client.createMachine({
          ...request,
          snapshot: "fresh",
        });

        const fresh = path.join(fake.root(freshId) ?? "", keys);

        expect(yield* read(path.join(fake.root(dev) ?? "", keys))).toBe(
          `${theirs}\n${operatorKey}\n`
        );
        expect(
          fake.calls.filter((call) => call === `exec ${dev}`)
        ).toHaveLength(3);
        expect(yield* read(fresh)).toBe(`\n${operatorKey}\n`);
        expect((yield* stat(fresh)).mode & 0o777).toBe(0o600);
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
          eventually(machine(name), ({ phase }) => phase === "failed")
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
        expect(rested[0]?.error?.message).toContain(
          "nothing will start it again"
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
    "machines at rest are read together, once a recheck for their host, not each on its own",
    () =>
      Effect.gen(function* () {
        const { client, fake } = yield* served({
          recheck: Duration.millis(100),
        });

        const ids = idsOf(
          yield* Effect.forEach([1, 2, 3], () =>
            Effect.map(client.createMachine(request), (op) => op.machine)
          )
        );

        fake.observed.length = 0;
        const batch = ids.toSorted().join(",");
        yield* eventually(
          Effect.sync(() =>
            fake.observed.slice(-3).map((names) => names.toSorted().join(","))
          ),
          (reads) =>
            reads.length === 3 && reads.every((names) => names === batch)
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
        yield* client.stopMachine({ id: dev });
        fake.calls.length = 0;
        yield* release;
        yield* Effect.sleep(Duration.millis(300));

        expect(fake.calls).toStrictEqual([]);
        expect(at(yield* machine(dev))).toStrictEqual([
          "stopped",
          "stopped",
          "settled",
        ]);
      })
  );

  it.effect(
    "a reading of a machine that a request changed while it read is dropped, not acted on",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, rests } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        for (const held of fake.machines.values()) {
          held.state = "stopped";
        }

        const { entered, release } = fake.holdNextObserve();

        yield* entered;
        yield* asking.stopMachine({ id: dev });
        fake.calls.length = 0;
        yield* release;

        const stopped = yield* rests(dev);

        expect(at(stopped)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(fake.calls).toStrictEqual([]);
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

        const full = yield* Effect.flip(client.createMachine(request));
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
    "a delete that fails answers the failure, and runs once more at each recheck, not before, until it succeeds",
    () =>
      Effect.gen(function* () {
        const { client, fake, rows } = yield* served({
          recheck: Duration.millis(400),
        });

        const deletes = () =>
          fake.calls.filter((call) => call.startsWith("delete"));

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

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
        expect(deletes()).toStrictEqual([
          `delete ${dev}`,
          `delete ${dev}`,
          `delete ${dev}`,
        ]);
      })
  );

  it.effect(
    "a delete on a host that stays down asks it once a recheck, and acts once it answers",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, host, rows } = yield* served({
          recheck: Duration.millis(200),
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host.dispose;

        const asked = { count: 0 };

        const standIn = yield* Effect.acquireRelease(
          Effect.callback<ReturnType<typeof createHttpServer>>((resume) => {
            const server = createHttpServer(testTls, (_request, response) => {
              asked.count += 1;
              response.writeHead(503).end();
            });

            server.listen(Number(new URL(host.url).port), "127.0.0.1", () => {
              resume(Effect.succeed(server));
            });
          }),
          (server) =>
            Effect.callback<undefined>((resume) => {
              server.closeAllConnections();
              server.close(() => {
                resume(Effect.undefined);
              });
            })
        );

        yield* asking.deleteMachine({ id: dev });
        yield* Effect.sleep(Duration.millis(500));

        const answered = asked.count;

        yield* Effect.callback<undefined>((resume) => {
          standIn.closeAllConnections();
          standIn.close(() => {
            resume(Effect.undefined);
          });
        });

        yield* restartedHost(host);
        yield* eventually(rows, (left) => left.length === 0);

        expect(answered).toBeGreaterThan(0);
        expect(answered).toBeLessThan(20);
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

        yield* asking.stopMachine({ id: dev });
        yield* stop.entered;
        yield* host.dispose;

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

  it.effect("a capacity read that fails names the host unreachable", () =>
    Effect.gen(function* () {
      const { client, fake } = yield* served({
        runtime: { runtime: { ramBudgetMib: 16_384 } },
      });

      fake.failNext(
        "capacity",
        new Internal({ message: "tart list exited 1" })
      );

      expect(yield* client.getCapacity()).toStrictEqual({
        usage: [],
        unreported: [
          {
            host: "smolvm",
            state: "unreachable",
            problem: "tart list exited 1",
          },
        ],
      });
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
    "ports skip one that something else listens on, and concurrent creates get distinct ones",
    () =>
      Effect.gen(function* () {
        yield* Scope.provide(
          heldElsewhere(portsOfHere.first),
          yield* Effect.scope
        );

        const { client, row } = yield* served({
          runtime: { ports: portsOfHere },
        });

        const machines = yield* Effect.forEach(
          [1, 2, 3],
          () => Effect.map(client.createMachine(request), (op) => op.machine),
          { concurrency: "unbounded" }
        );

        const rows = yield* Effect.forEach(idsOf(machines), row);

        const taken = rows
          .map(({ endpoint }) => endpoint?.port ?? 0)
          .toSorted((a, b) => a - b);

        expect(taken).toStrictEqual([
          portsOfHere.first + 1,
          portsOfHere.first + 2,
          portsOfHere.first + 3,
        ]);
      })
  );

  it.effect(
    "a start of a stopped smolvm machine whose port another program holds fails Capacity, naming the port and the cure, with nothing sent to boot it, and starts once the port is free",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine, row } = yield* served({
          runtime: { ports: portsOfHere },
        });

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });

        const port = (yield* row(dev)).endpoint?.port;

        if (port === undefined) {
          return yield* Effect.die("a made smolvm machine with no port");
        }

        const holding = yield* Scope.make();

        yield* Scope.provide(heldElsewhere(port), holding);
        fake.calls.length = 0;

        const refused = yield* Effect.flip(client.startMachine({ id: dev }));
        const failed = yield* machine(dev);

        yield* Scope.close(holding, Exit.void);

        const { machine: started } = yield* client.startMachine({ id: dev });

        expect([refused._tag, refused.message]).toStrictEqual([
          "Capacity",
          `startMachine ${dev} needs port ${port} on 127.0.0.1, which another program on this host holds: free it, then ask again`,
        ]);
        expect([failed.state, failed.phase]).toStrictEqual([
          "stopped",
          "failed",
        ]);
        expect(
          fake.calls.filter((call) => call.startsWith("start"))
        ).toStrictEqual([`start ${dev}`]);
        expect([started.state, (yield* row(dev)).endpoint?.port]).toStrictEqual(
          ["running", port]
        );
      })
  );

  it.effect(
    "a host whose ports are all taken refuses before creating a machine or a receipt",
    () =>
      Effect.gen(function* () {
        const { client } = yield* served({
          runtime: {
            ports: { first: portsOfHere.first, last: portsOfHere.first + 1 },
          },
        });

        yield* client.createMachine(request);
        yield* client.createMachine(request);

        const requestId = "no-port";

        const full = yield* Effect.flip(
          client.createMachine({ ...request, requestId })
        );

        expect(full._tag).toBe("Capacity");
        expect(full.message).toBe(
          `no free port in ${portsOfHere.first}-${portsOfHere.first + 1} on 127.0.0.1`
        );
        expect(yield* client.listMachines()).toHaveLength(2);
        expect(
          yield* Effect.flip(client.lookupRequest({ requestId }))
        ).toMatchObject({ _tag: "NotFound" });
      })
  );

  it.effect(
    "a resize grows a stopped machine, admitting nothing, and records its sizes",
    () =>
      Effect.gen(function* () {
        const { client, fake, row } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });
        fake.calls.length = 0;

        const { machine: resized } = yield* client.resizeMachine({
          id: dev,
          ...doubled,
        });

        expect(sizesOf(resized)).toStrictEqual([4, 8192, 80]);
        expect(at(resized)).toStrictEqual(["stopped", "stopped", "settled"]);
        expect(sizesOf(yield* row(dev))).toStrictEqual([4, 8192, 80]);
        expect(fake.calls.some((call) => call.startsWith("admit"))).toBe(false);
      })
  );

  it.effect(
    "a resize to less RAM than the machine has is refused before anything is recorded also where its last step failed, each time it is asked",
    () =>
      Effect.gen(function* () {
        const { client, fake, machine, row } = yield* served();

        const {
          machine: { id: dev },
        } = yield* client.createMachine({
          ...request,
          ...doubled,
        });

        yield* client.stopMachine({ id: dev });
        fake.failNext("start", new Internal({ message: "start refused" }));
        yield* Effect.flip(client.startMachine({ id: dev }));

        const failed = yield* machine(dev);
        const before = yield* row(dev);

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
          yield* lostResize;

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
        const { dev, client, fake, machine } = yield* lostResize;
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
    "an unconfirmed resize never lets a later request shrink the disk",
    () =>
      Effect.gen(function* () {
        const { dev, client, machine, shown } = yield* lostResize;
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

  it.effect(
    "a copy whose preparation fails is undone and releases its port",
    () =>
      Effect.gen(function* () {
        const { client, fake, row } = yield* served({
          runtime: {
            ports: { first: portsOfHere.first, last: portsOfHere.first },
          },
        });

        fake.failNext("exec", new Internal({ message: "sshd didn't start" }));

        const error = yield* Effect.flip(client.createMachine(request));
        const box = failedId(error);

        const undone = yield* row(box);

        expect([error._tag, error.message]).toStrictEqual([
          "Internal",
          "sshd didn't start",
        ]);
        expect([undone.state, undone.error?.message]).toStrictEqual([
          "undone",
          "sshd didn't start",
        ]);
        expect(
          fake.calls.filter((call) => call.endsWith(` ${box}`))
        ).toStrictEqual([
          `admit ${box}`,
          `create ${box}`,
          `exec ${box}`,
          `exec ${box}`,
          `exec ${box}`,
          `delete ${box}`,
        ]);
        expect(fake.machines.has(box)).toBe(false);

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        expect((yield* row(id)).endpoint?.port).toBe(portsOfHere.first);
      })
  );

  it.effect(
    "a build holds the server's keys, and a create cloned from it holds each once",
    () =>
      Effect.gen(function* () {
        const { client, fake, host, store } = yield* served();
        const [copy] = yield* store.copies;

        const {
          machine: { id: box },
        } = yield* client.createMachine(request);

        expect(
          yield* read(
            path.join(
              host.dir,
              "copies",
              copy?.instance ?? "",
              "home/admin/.ssh/authorized_keys"
            )
          )
        ).toBe(`\n${operatorKey}\n`);
        expect(
          yield* read(
            path.join(fake.root(box) ?? "", "home/admin/.ssh/authorized_keys")
          )
        ).toBe(`\n${operatorKey}\n`);
      })
  );
});
