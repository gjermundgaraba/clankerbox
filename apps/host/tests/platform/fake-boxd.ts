import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";

import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import type { Api, Vm } from "../../src/platform/boxd/api.ts";
import type { Chunk, Open } from "../../src/platform/boxd/exec.ts";
import { callStalls } from "../call-stalls.ts";
import { furnish, writeStubs } from "../fake-runtime.ts";
import { lateLandings } from "../late-landing.ts";
import type { Dropped, Faults } from "../runtime-contract.ts";

export const image = "89abcdef-0123-4567-89ab-0123456789ab";

export const sizes = { cpu: 1, memoryMiB: 4096, diskGiB: 100 };
export const larger = { cpu: 2, memoryMiB: 8192, diskGiB: 100 };

const base: Vm = {
  ...sizes,
  id: image,
  state: "stopped",
  source: undefined,
  instance: undefined,
  owned: true,
  private: true,
  timersOff: true,
};

const noWire = (): never => {
  throw new Error("the fake exchanges chunks in memory");
};

const guestExec = Effect.fnUntraced(function* (
  vms: ReadonlyMap<string, Vm>,
  root: (id: string) => string,
  bin: string
) {
  const active = new Set<ChildProcessWithoutNullStreams>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const child of active) {
        if (child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
        }
      }
    })
  );

  const open: Open = () => {
    let child: ChildProcessWithoutNullStreams | undefined;

    const call = new Duplex({
      objectMode: true,
      read() {
        child?.stdout.resume();
      },
      write({ data, command, vmId }: Chunk, _encoding, done) {
        if (child !== undefined && data !== undefined) {
          child.stdin.write(data, done);

          return;
        }

        if (
          vmId === undefined ||
          command === undefined ||
          vms.get(vmId)?.state !== "running"
        ) {
          done(new Error("no running guest or command"));

          return;
        }

        const disk = root(vmId);

        const guest = spawn("/bin/sh", ["-c", command], {
          cwd: disk,
          detached: true,
          env: {
            CLANKERBOX_ROOT: disk,
            CLANKERBOX_USER: "root",
            PATH: `${bin}:/usr/bin:/bin`,
          },
        });

        child = guest;
        active.add(guest);
        guest.once("exit", () => {
          active.delete(guest);
        });
        guest.stdout.on("data", (bytes: Buffer) => {
          if (!call.push({ data: bytes })) {
            guest.stdout.pause();
          }
        });
        guest.stderr.on("data", (bytes: Buffer) => {
          call.push({ data: bytes, isStderr: true });
        });
        guest.once("close", (code) => {
          call.push({ exitCode: code ?? 1 });
          call.emit("status", { code: 0 });
          call.push(null);
        });
        done();
      },
      final(done) {
        child?.stdin.end();
        done();
      },
    });

    return Object.assign(call, {
      cancel: () => call.destroy(),
      getPeer: noWire,
      getAuthContext: noWire,
      serialize: noWire,
      deserialize: noWire,
    });
  };

  return open;
});

export const fakeBoxd = Effect.fnUntraced(function* (dir: string) {
  const vms = new Map<string, Vm>([[image, base]]);
  const forks: string[] = [];
  const publicRoutes = new Set<string>();
  const root = (id: string) => path.join(dir, "disks", id);
  const bin = writeStubs(dir);
  furnish(root(image), bin);
  mkdirSync(path.join(root(image), "etc/ssh"));
  writeFileSync(path.join(root(image), "etc/ssh/ssh_host_ed25519_key"), "");
  writeFileSync(
    path.join(root(image), "etc/passwd"),
    "root:x:0:0:root:/root:/bin/sh\n"
  );

  const late = lateLandings();
  const stalls = callStalls();
  let dropping: Dropped | undefined;
  let full = false;

  const call = <A>(request: Effect.Effect<A, Internal>, kind?: Dropped) =>
    Effect.gen(function* () {
      const held = yield* stalls.next();

      yield* held("start");
      const result = yield* request;
      yield* held("end");

      if (kind !== undefined && dropping === kind) {
        dropping = undefined;

        return yield* new Internal({ message: "lost reply" });
      }

      return result;
    });

  const update = (id: string, changes: Partial<Vm>) => {
    const vm = vms.get(id);

    if (vm === undefined) {
      throw new Error(`no vm ${id}`);
    }

    vms.set(id, { ...vm, ...changes });
  };

  const api: Api = {
    account: "fake",
    open: yield* guestExec(vms, root, bin),
    quota: call(
      Effect.sync(() => ({ limit: full ? vms.size : 100, used: vms.size }))
    ),
    list: call(Effect.sync(() => [...vms.values()])),
    get: (id) => call(Effect.sync(() => vms.get(id))),
    check: (id) =>
      call(
        Effect.suspend(() =>
          publicRoutes.has(id)
            ? Effect.fail(new Internal({ message: "public route" }))
            : Effect.undefined
        )
      ),
    fork: (source, instance) =>
      Effect.suspend(() => {
        forks.push(instance);

        return call(
          Effect.gen(function* () {
            const parent = vms.get(source);

            if (parent === undefined) {
              return yield* new Internal({ message: "no source" });
            }

            const id = randomUUID();

            const land = () => {
              cpSync(root(source), root(id), {
                recursive: true,
                verbatimSymlinks: true,
              });
              vms.set(id, {
                ...parent,
                id,
                instance,
                source,
                state: "running",
                timersOff: false,
              });
            };

            const later = late.next();

            if (later !== undefined) {
              yield* Effect.promise(async () => {
                await later(land);
              });

              return yield* new Internal({ message: "unconfirmed fork" });
            }

            land();

            return id;
          }),
          "make"
        );
      }),
    disableHibernate: (id) =>
      call(
        Effect.sync(() => {
          update(id, { timersOff: true });
        })
      ),
    resize: (id, to) =>
      call(
        Effect.sync(() => {
          update(id, to);
        })
      ),
    stop: (id) =>
      call(
        Effect.sync(() => {
          update(id, { state: "stopped" });
          const memory = path.join(root(id), "dev/shm");
          rmSync(memory, { recursive: true, force: true });
          mkdirSync(memory);
        })
      ),
    start: (id) =>
      call(
        Effect.sync(() => {
          update(id, { state: "running" });
        })
      ),
    remove: (id) =>
      call(
        Effect.sync(() => {
          if (vms.delete(id)) {
            rmSync(root(id), { recursive: true, force: true });
          }
        }),
        "delete"
      ),
  };

  const faults: Faults = {
    drift: (instance) =>
      Effect.sync(() => {
        for (const vm of vms.values()) {
          if (vm.instance === instance) {
            update(vm.id, { state: "stopped" });
          }
        }
      }),
    stall: stalls.stall,
    landLate: late.arm,
    dropAnswer: (kind) =>
      Effect.sync(() => {
        dropping = kind;
      }),
    quota: (on) =>
      Effect.sync(() => {
        full = on;
      }),
  };

  return {
    api,
    vms,
    forks,
    publicRoutes,
    faults,
    unmarked: Effect.succeed(Effect.sync(() => vms.get(image) === base)),
  };
});
