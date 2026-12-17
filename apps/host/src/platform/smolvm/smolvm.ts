import { totalmem } from "node:os";
import path from "node:path";

import {
  Internal,
  Unsizable,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import {
  Duration,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Redacted,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import type { Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import {
  atLeast,
  CannotStart,
  Handle,
  lastLines,
  missing,
  missingCopy,
  Runtime,
  stateReadWait,
  timeoutFail,
} from "../../runtime.ts";
import type {
  Command,
  Identity,
  Interface,
  MachineState,
  Observed,
  Sizes,
  Sizing,
  SharedCopies,
  Target,
} from "../../runtime.ts";
import type { HostSettings } from "../../settings.ts";
import { inUse } from "../../usage.ts";
import { makeArchives } from "../archives/archives.ts";
import type { Archives } from "../archives/archives.ts";
import { cliIn, expect, failure, files, searchPath } from "../process.ts";
import * as Acl from "./acl.ts";
import { budgeted, checkRamBudget } from "./admission.ts";
import { aloneOnBox, boxLock } from "./one-per-box.ts";
import {
  compatibility,
  format,
  incompatible,
  sharedVersion,
  validatePack,
} from "./pack.ts";
import { traits } from "./traits.ts";

const Size = Schema.Int.check(Schema.isGreaterThan(0));

export const SmolvmSettings = Schema.Struct({
  prefix: Schema.String,
  archives: Schema.optionalKey(
    Schema.Struct({
      endpoint: Schema.String.check(
        Schema.makeFilter((value: string) => {
          const url = URL.parse(value);

          return (
            (url?.protocol === "https:" && url.href === `${url.origin}/`) ||
            "an HTTPS origin without a path or credentials"
          );
        })
      ),
      region: Schema.NonEmptyString,
      bucket: Schema.NonEmptyString,
      cacheBytes: Size,
      accessKeyIdFile: Schema.NonEmptyString,
      secretAccessKeyFile: Schema.NonEmptyString,
    })
  ),
});

const mib = 1024 * 1024;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/systemd_scope.rs#L229
const reservedMib = (hostRamMib: number) =>
  Math.min(
    Math.max(Math.floor((hostRamMib * 6) / 100), 8192),
    Math.floor(hostRamMib / 4)
  );

export const ramBudget = (hostRamMib: number) =>
  hostRamMib - reservedMib(hostRamMib);

export interface Settings {
  readonly prefix: string;
  readonly publishAddress: string;
  readonly ramBudgetMib: number;
  readonly stateDir: string;
}

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/data/storage.rs#L14
const defaultStorageGib = 20;

export const pathsIn = (stateDir: string) => ({
  dataDir: path.join(stateDir, "smolvm"),
  store: path.join(stateDir, "copies"),
});

export const minimumVersion = "1.37.7";

const supported = atLeast(minimumVersion);

const checkSize: Interface["checkSize"] = ({ cpu, memoryMiB, diskGiB }) =>
  cpu > 16 ||
  memoryMiB < 64 ||
  memoryMiB > 0xff_ff_ff_ff ||
  diskGiB > 0xff_ff_ff_ff
    ? new Unsizable({
        message:
          "smolvm supports at most 16 vCPUs, 64–4294967295 MiB of memory and up to 4294967295 GiB of disk",
      })
    : undefined;

const instanceChars = 8;

const named = (resource: Identity): string =>
  `${resource.name}-${resource.instance.slice(0, instanceChars)}`;

export const copyName = (copy: Identity): Handle => Handle.make(copy.instance);

// smolvm takes a VM whose name begins image-seed- or init-bake- for a builder of its own, and deletes it:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/image_seed.rs#L1607-L1627
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L1143-L1164
export const machineName = (machine: Identity): Handle =>
  Handle.make(`cbx-${named(machine)}`);

const forwarded = (port: number) => `${port}:22`;

const observeConcurrency = 8;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L127
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/process.rs#L4104
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/state_probe.rs#L44
const exitWait = Duration.seconds(30);

const exitPause = Duration.millis(500);

const machineReadWait = Duration.subtract(stateReadWait, Duration.seconds(1));

export const observeEach = (
  machines: readonly Target[],
  read: (machine: Target) => Effect.Effect<MachineState, Internal>
): Effect.Effect<Observed> =>
  Effect.flatMap(Semaphore.make(observeConcurrency), (turns) =>
    Effect.forEach(
      machines,
      (machine) =>
        turns
          .withPermits(1)(read(machine))
          .pipe(
            timeoutFail(
              machineReadWait,
              () =>
                new Internal({
                  message: `no answer within ${Duration.format(machineReadWait)}`,
                })
            ),
            Effect.catch((error): Effect.Effect<MachineState> =>
              Effect.as(
                Effect.logWarning(
                  `couldn't read ${machine.name}'s state: ${error.message}`
                ),
                "unknown" as const
              )
            ),
            Effect.map((state) => [machine.name, state] as const)
          ),
      { concurrency: "unbounded" }
    ).pipe(Effect.map((entries): Observed => new Map(entries)))
  );

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/systemd_scope.rs#L469
const scopeName = (native: string): string => `smolvm-vm-${native}.scope`;

// smolvm prefers a plain template. It expands a .zst into a staging file on first use and
// publishes it beside the .zst unless another launch published it first:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/crates/smolvm-pack/src/assets.rs#L578-L609
// https://github.com/smol-machines/smolvm/blob/v1.37.7/crates/smolvm-pack/src/assets.rs#L669-L694
export const templates = [
  "storage-template.ext4",
  "overlay-template.ext4",
] as const;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L392
// Linux's limit, past which smolvm reaches a socket through a short alias under /tmp, but for the
// readiness socket it binds as it is:
// https://github.com/smol-machines/libkrun/blob/4d910e78891e657072abf9c5de7c7c9af2b63f08/src/socket/src/lib.rs#L35
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L1820-L1827
const socketPathMax = 107;

export const controlSocket = (dataDir: string): string =>
  path.join(dataDir, ".cache", "smolvm", "vms", "0".repeat(16), "control.sock");

const agentRootfs = (settings: Pick<Settings, "prefix">): string =>
  path.join(settings.prefix, ".local", "share", "smolvm", "agent-rootfs");

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/process.rs#L1567
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/process.rs#L513
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/usage.rs#L178
// https://github.com/tokio-rs/tracing/blob/tracing-subscriber-0.3.23/tracing-subscriber/src/fmt/fmt_layer.rs#L743
export const environment = (settings: Settings) => ({
  PATH: searchPath,
  HOME: pathsIn(settings.stateDir).dataDir,
  SMOLVM_DATA_DIR: pathsIn(settings.stateDir).dataDir,
  SMOLVM_AGENT_ROOTFS: agentRootfs(settings),
  SMOLVM_VM_USE_SCOPE: "1",
  SMOLVM_OOM_VICTIM_ORDER: "0",
  SMOLVM_USAGE: "0",
  SMOLVM_PUBLISH_ADDR: settings.publishAddress,
  SMOLVM_EGRESS_FLOOR: "strict",
  NO_COLOR: "1",
});

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/config.rs#L42
const RecordState = Schema.Literals([
  "created",
  "running",
  "stopped",
  "paused",
  "pausing",
  "failed",
  "unreachable",
  "frozen",
]);

type RecordState = typeof RecordState.Type;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/vm_common.rs#L3586
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/vm_common.rs#L3605
const decodeStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      state: RecordState,
      pid: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    })
  )
);

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/vm_common.rs#L3707
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/data/errors.rs#L74
const unknownTo = (native: string): string => `Error: vm not found: ${native}`;

const decodeList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.String }))
  )
);

// `pack create -o` names the executable stub, and the pack is beside it with this suffix:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/pack.rs#L702-L719
const packStub = "machine";

const packSuffix = ".smolmachine";

// 16 hex digits of the seed's key, then the calling smolvm's PID, which Linux keeps under 2^22:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/image_seed.rs#L441-L443
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/image_seed.rs#L1289
// https://man7.org/linux/man-pages/man5/proc_sys_kernel.5.html
const seedBuilder = /^image-seed-[0-9a-f]{16}-(?<pid>[1-9]\d{0,6})$/u;

const pidLimit = 2 ** 22;

const seedCaller = (name: string): number | undefined => {
  const pid = Number(seedBuilder.exec(name)?.groups?.["pid"]);

  return pid < pidLimit ? pid : undefined;
};

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/vm_common.rs#L3562
const decodeSizes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      cpus: Size,
      memory_mib: Size,
      storage_gb: Schema.NullOr(Size),
    })
  )
);

const alive: ReadonlySet<RecordState> = new Set([
  "running",
  "pausing",
  "unreachable",
  "frozen",
]);

// smolvm's `serve` daemon can pause a machine under memory pressure:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/api/memory_pressure.rs#L815
export const stateOf = (state: RecordState): MachineState =>
  alive.has(state) ? "running" : "stopped";

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/config.rs#L55-L63
const startsAfresh: RecordState = "unreachable";

const seenAs = (recorded: RecordState | "missing"): MachineState => {
  if (recorded === "missing") {
    return "missing";
  }

  return recorded === startsAfresh ? "stopped" : stateOf(recorded);
};

const leftBehind = (
  what: string,
  work: Effect.Effect<void, Internal>
): Effect.Effect<void> =>
  work.pipe(
    Effect.catch((error) => Effect.logWarning(`${what}: ${error.message}`))
  );

const given = (flag: string, size: number | undefined) =>
  size === undefined ? [] : [flag, String(size)];

export const processEnded = (pid: number): Effect.Effect<boolean> =>
  Effect.match(
    Effect.try({
      try: () => process.kill(pid, 0),
      catch: (error) =>
        Predicate.hasProperty(error, "code") && error.code === "ESRCH",
    }),
    { onSuccess: () => false, onFailure: (gone) => gone }
  );

export interface Probes {
  readonly uid: number | undefined;
  readonly ended: (pid: number) => Effect.Effect<boolean>;
  readonly firstAclHolder: (
    directory: string
  ) => Effect.Effect<string | undefined, Internal>;
}

const compatible = (copy: {
  readonly format: string;
  readonly compatibility: string;
}) =>
  copy.format === format && copy.compatibility === compatibility
    ? Effect.void
    : Effect.fail(incompatible());

export const make = (
  settings: Settings,
  { uid, ended, firstAclHolder }: Probes,
  archives?: Archives
): Effect.Effect<
  Interface,
  HostError | CannotStart,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const binary = path.join(settings.prefix, "smolvm");
    const paths = pathsIn(settings.stateDir);
    const { run, exec } = yield* cliIn(environment(settings));

    const smolvm = (args: readonly string[], what: string) =>
      run(binary, args, `smolvm ${what}`);

    const call = (args: readonly string[], what: string) =>
      Effect.flatMap(smolvm(args, what), (ran) =>
        expect(ran, `smolvm ${what}`)
      );

    const systemctl = (args: readonly string[], what: string) =>
      Effect.flatMap(run("systemctl", args, `systemctl ${what}`), (ran) =>
        expect(ran, `systemctl ${what}`)
      );

    const removeAll = (directory: string) =>
      files(
        `couldn't remove ${directory}`,
        fs.remove(directory, { recursive: true, force: true })
      );

    const exists = (file: string) =>
      files(`couldn't check ${file}`, fs.exists(file));

    if (uid !== 0) {
      return yield* new CannotStart({
        message: `a smolvm host runs as root, and this one runs as uid ${uid ?? "unknown"}`,
      });
    }

    const socket = controlSocket(paths.dataDir);

    if (Buffer.byteLength(socket) > socketPathMax) {
      return yield* new CannotStart({
        message: `smolvm's sockets under ${paths.dataDir} would need ${Buffer.byteLength(socket)} bytes, past Linux's ${socketPathMax}: use a shorter state dir`,
      });
    }

    for (const template of templates) {
      const file = path.join(settings.prefix, template);

      const present = yield* Effect.forEach([file, `${file}.zst`], exists);

      if (!present.includes(true)) {
        return yield* new CannotStart({
          message: `smolvm prefix ${settings.prefix} has neither ${template} nor ${template}.zst: install smolvm into it with install.sh`,
        });
      }
    }

    const withAcl = yield* firstAclHolder(agentRootfs(settings));

    if (withAcl !== undefined) {
      return yield* new CannotStart({
        message: `smolvm prefix ${settings.prefix} carries POSIX ACLs, as on ${withAcl}, which smolvm's guest kernel can't copy up, so publishing a builder would fail "Not supported": strip them with setfacl -bR ${settings.prefix}`,
      });
    }

    const reported = (yield* call(["--version"], "--version")).stdout.trim();

    const version = reported.replace(/^smolvm /u, "");

    if (version === reported || !supported(version)) {
      return yield* new CannotStart({
        message: `${binary} reports "${reported}", and this host needs smolvm ${minimumVersion} or later`,
      });
    }

    const staging = path.join(settings.stateDir, "exports");

    if (archives !== undefined) {
      if (
        process.platform !== "linux" ||
        process.arch !== "x64" ||
        version !== sharedVersion
      ) {
        return yield* incompatible();
      }

      yield* removeAll(staging);
    }

    const recordOf = (native: string) =>
      Effect.flatMap(
        smolvm(
          ["machine", "status", "--name", native, "--json"],
          `machine status ${native}`
        ),
        (
          ran
        ): Effect.Effect<
          | {
              readonly state: RecordState;
              readonly pid: number | undefined;
            }
          | "missing",
          Internal
        > => {
          if (ran.exitCode === 0) {
            return decodeStatus(ran.stdout).pipe(
              Effect.map(({ state, pid }) => ({
                state,
                pid: pid ?? undefined,
              })),
              Effect.mapError(
                (error) =>
                  new Internal({
                    message: `smolvm machine status ${native} answered something unexpected: ${error.message}`,
                  })
              )
            );
          }

          const unknown = unknownTo(native);

          return ran.stderr.split("\n").some((line) => line.trim() === unknown)
            ? Effect.succeed("missing" as const)
            : Effect.fail(failure(`smolvm machine status ${native}`, ran));
        }
      );

    const status = (native: string) =>
      Effect.map(recordOf(native), (found) =>
        found === "missing" ? found : found.state
      );

    // Launch creates either missing disk, even for a stopped record:
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L149-L199
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L550-L561
    const statusWithDisks = Effect.fnUntraced(function* (
      native: string
    ): Effect.fn.Return<RecordState | "missing", Internal> {
      const recorded = yield* status(native);

      if (recorded === "missing") {
        return recorded;
      }

      const { stdout } = yield* call(
        ["machine", "data-dir", "--name", native],
        `machine data-dir ${native}`
      );

      for (const disk of ["storage", "overlay"]) {
        const base = path.join(stdout.trimEnd(), disk);

        if (
          !(yield* exists(`${base}.qcow2`)) &&
          !(yield* exists(`${base}.raw`))
        ) {
          return "missing";
        }
      }

      return recorded;
    });

    const state = (native: string): Effect.Effect<MachineState, Internal> =>
      Effect.map(status(native), (recorded) =>
        recorded === "missing" ? recorded : stateOf(recorded)
      );

    const exited = (native: string, error: Internal) =>
      status(native).pipe(
        Effect.repeat({
          until: (recorded) => recorded !== "unreachable",
          schedule: Schedule.spaced(exitPause),
        }),
        Effect.mapError(
          (read) =>
            new Internal({ message: `${error.message}; then ${read.message}` })
        ),
        timeoutFail(
          exitWait,
          () =>
            new Internal({
              message: `${error.message}; smolvm still read it unreachable ${Duration.format(exitWait)} later`,
            })
        ),
        Effect.flatMap((recorded) =>
          recorded === "stopped" || recorded === "missing"
            ? Effect.void
            : Effect.fail(error)
        )
      );

    const observe = (machines: readonly Target[]) =>
      observeEach(machines, (machine) =>
        Effect.map(statusWithDisks(machine.handle), seenAs)
      );

    const holdingRam = (machines: readonly Target[]) =>
      observeEach(machines, (machine) => state(machine.handle));

    const requireStopped = Effect.fnUntraced(function* (machine: Target) {
      const recorded = yield* status(machine.handle);

      if (recorded === "missing") {
        return yield* missing(traits.runtime, machine);
      }

      if (recorded !== "stopped") {
        return yield* new WrongState({
          message: `smolvm reads machine ${machine.name} ${recorded}, and publishes only a stopped builder`,
          machine: machine.name,
          state: recorded,
        });
      }
    });

    const storedAt = (native: string) => path.join(paths.store, native);

    const packOf = Effect.fnUntraced(function* (copy: Target) {
      const pack = path.join(storedAt(copy.handle), `${packStub}${packSuffix}`);

      if (!(yield* exists(pack))) {
        return yield* missingCopy(traits.runtime, copy);
      }

      return pack;
    });

    // A stop whose VMM outlives its SIGKILL succeeds, saying so on stderr, and the
    // stopped record keeps that PID until a start finds it gone:
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/config.rs#L1315-L1321
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/process.rs#L4124-L4138
    const released = (native: string, warning: string) =>
      Effect.gen(function* () {
        const found = yield* recordOf(native);

        if (
          found === "missing" ||
          found.state !== "stopped" ||
          found.pid === undefined
        ) {
          return;
        }

        const { pid } = found;

        yield* ended(pid).pipe(
          Effect.repeat({
            until: (gone) => gone,
            schedule: Schedule.spaced(exitPause),
          }),
          timeoutFail(
            exitWait,
            () =>
              new Internal({
                message: `smolvm stopped ${native}, but its process ${pid} still ran ${Duration.format(exitWait)} later: ${lastLines(warning)}`,
              })
          )
        );
      });

    const halt = (native: string) =>
      Effect.uninterruptible(
        call(
          ["machine", "stop", "--name", native],
          `machine stop ${native}`
        ).pipe(
          Effect.matchEffect({
            onFailure: (error) => exited(native, error),
            onSuccess: (ran) => released(native, ran.stderr),
          })
        )
      );

    const stopped = (native: string, recorded: RecordState | "missing") =>
      Effect.gen(function* () {
        if (recorded === "missing" || !alive.has(recorded)) {
          return;
        }

        yield* halt(native);
      });

    const removing = (native: string, recorded: RecordState | "missing") =>
      Effect.gen(function* () {
        const scope = scopeName(native);

        if (recorded === "missing") {
          return;
        }

        if (stateOf(recorded) === "running") {
          yield* call(
            ["machine", "stop", "--name", native, "--timeout", "0"],
            `machine stop ${native}`
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`delete ${native}: ${error.message}`)
            )
          );
        }

        const loaded = yield* systemctl(
          ["show", "--property=LoadState", "--value", scope],
          `show ${scope}`
        );

        const killed = loaded.stdout.trim() === "loaded";

        if (killed) {
          yield* systemctl(
            ["kill", "--signal=SIGKILL", scope],
            `kill ${scope}`
          );
        }

        yield* call(
          ["machine", "delete", "--name", native, "--force"],
          `machine delete ${native}`
        );

        if (killed) {
          yield* Effect.ignore(
            systemctl(["reset-failed", scope], `reset-failed ${scope}`)
          );
        }
      });

    const removeNative = (native: string) =>
      Effect.flatMap(status(native), (recorded) => removing(native, recorded));

    const listed = Effect.flatMap(
      call(["machine", "ls", "--json"], "machine ls"),
      (ran) =>
        Effect.mapError(
          decodeList(ran.stdout),
          (error) =>
            new Internal({
              message: `smolvm machine ls answered something unexpected: ${error.message}`,
            })
        )
    );

    const boot = (native: string) =>
      call(["machine", "start", "--name", native], `machine start ${native}`);

    // A stopped machine is copied as a pack, which smolvm makes in a helper VM of its own that
    // reads a copy-on-write view of the machine's storage disk, so the machine itself never boots
    // and smolvm never reads it running:
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/pack.rs#L1099-L1118
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/pack_export.rs#L578-L619
    // The pack holds the container's root filesystem, the image's layers flattened under what the
    // guest wrote, and with --include-workspace its /workspace; the rest of the storage disk,
    // smolvm's layer cache and volumes, stays behind.
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/pack_export.rs#L1714-L1807
    // The helper defaults to at most 4 GiB of RAM:
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/pack_export.rs#L476-L521
    const packed = (machine: Target, directory: string) =>
      Effect.gen(function* () {
        const stub = path.join(directory, packStub);

        yield* files(
          `couldn't create ${directory}`,
          fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
        );
        yield* call(
          [
            "pack",
            "create",
            "--from-vm",
            machine.handle,
            "--include-workspace",
            "-o",
            stub,
          ],
          `pack create ${machine.handle}`
        );
        yield* removeAll(stub);
      });

    // A create from a pack takes the sizes, network and ports a create from an image does, the
    // pack's own sizes only its defaults:
    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/machine_spec.rs#L1111-L1239
    const created = (
      native: string,
      source: readonly [flag: "--image" | "--from", value: string],
      machine: Sizes,
      port: number
    ) =>
      Effect.andThen(
        call(
          [
            "machine",
            "create",
            "--name",
            native,
            ...source,
            "--cpus",
            String(machine.cpu),
            "--mem",
            String(machine.memoryMiB),
            "--net",
            "--net-backend",
            "virtio-net",
            "-p",
            forwarded(port),
            "--storage",
            String(machine.diskGiB),
          ],
          `machine create ${native}`
        ),
        boot(native)
      );

    const updated = (native: string, to: Sizing) => {
      const flags = [
        ...given("--cpus", to.cpu),
        ...given("--mem", to.memoryMiB),
        ...given("--storage", to.diskGiB),
      ];

      return flags.length === 0
        ? Effect.void
        : Effect.asVoid(
            call(
              ["machine", "update", "--name", native, ...flags],
              `machine update ${native}`
            )
          );
    };

    const heldMib = Effect.gen(function* () {
      const held = (yield* listed).flatMap(({ name }) =>
        seedCaller(name) === undefined ? [] : [scopeName(name)]
      );

      if (held.length === 0) {
        return 0;
      }

      const shown = yield* systemctl(
        ["show", "--property=MemoryCurrent", "--value", ...held],
        "show the image seeds' memory"
      );

      const bytes = shown.stdout
        .split("\n")
        .filter((line) => /^\d+$/u.test(line))
        .reduce((sum, line) => sum + Number(line), 0);

      return Math.ceil(bytes / mib);
    });

    const execIn = Effect.fn("Smolvm.exec")(
      (machine: Target, { argv, stdin }: Command) =>
        exec(
          binary,
          [
            "machine",
            "exec",
            "--name",
            machine.handle,
            "--user",
            "root",
            "-i",
            "--",
            ...argv,
          ],
          stdin,
          `smolvm machine exec ${machine.handle}`
        )
    );

    const exporting = yield* Semaphore.make(1);

    const share = (storage: Archives): SharedCopies => ({
      scope: storage.scope,
      probe: (copy) => Effect.andThen(compatible(copy), storage.probe(copy)),
      access: storage.access,
      remove: storage.remove,
      publish: Effect.fnUntraced(function* (machine, output, progress) {
        yield* requireStopped(machine);
        const directory = path.join(staging, output.instance);
        const pack = path.join(directory, packStub + packSuffix);

        const archive = yield* Effect.andThen(
          packed(machine, directory),
          storage.publish(output, pack, progress)
        ).pipe(
          Effect.ensuring(
            leftBehind("remove staged snapshot", removeAll(directory))
          )
        );

        return {
          ...archive,
          _tag: "verified",
          format,
          compatibility,
        } as const;
      }, exporting.withPermits(1)),
      make: Effect.fnUntraced(function* (machine, copy, port, progress) {
        yield* compatible(copy);
        const pack = yield* storage.acquire(copy, progress);
        const handle = machineName(machine);
        yield* created(handle, ["--from", pack], machine, port);

        return { handle, sizes: machine };
      }, Effect.scoped),
    });

    return {
      ...(archives === undefined ? {} : { shared: share(archives) }),
      version,
      checkSize,
      reach: { _tag: "published" },
      admission: {
        admit: Effect.fn("Smolvm.admit")((activation) =>
          Effect.flatMap(heldMib, (held) =>
            checkRamBudget(settings.ramBudgetMib, activation, holdingRam, held)
          )
        ),
      },
      traits,
      find: Effect.fn("Smolvm.find")((machine) => {
        const handle = machineName(machine);

        return Effect.map(status(handle), (recorded) =>
          recorded === "missing" ? undefined : handle
        );
      }),
      derivedCopyHandle: copyName,
      checkCopy: (copy) => Effect.asVoid(packOf(copy)),
      observe: Effect.fn("Smolvm.observe")(observe),
      capacity: Effect.fn("Smolvm.capacity")((machines) =>
        Effect.map(inUse(machines, holdingRam), ({ running, unread }) =>
          budgeted(running, unread, settings.ramBudgetMib)
        )
      ),
      publish: Effect.fn("Smolvm.publish")(function* (machine, copy) {
        const handle = copyName(copy);

        yield* requireStopped(machine);
        yield* packed(machine, storedAt(handle)).pipe(
          Effect.onError(() =>
            leftBehind(
              `remove incomplete copy ${copy.name}`,
              removeAll(storedAt(handle))
            )
          )
        );

        return handle;
      }),
      make: Effect.fn("Smolvm.make")(function* (machine, origin, port) {
        const native = machineName(machine);

        if (origin._tag === "image") {
          yield* created(native, ["--image", origin.image], machine, port);
        } else {
          const pack = yield* packOf(origin.copy);
          yield* created(native, ["--from", pack], machine, port);
        }

        return {
          handle: native,
          sizes: {
            cpu: machine.cpu,
            memoryMiB: machine.memoryMiB,
            diskGiB: machine.diskGiB,
          },
        };
      }),
      deleteCopy: Effect.fn("Smolvm.deleteCopy")((copy) =>
        removeAll(storedAt(copy.handle))
      ),
      start: Effect.fn("Smolvm.start")((machine) =>
        Effect.gen(function* () {
          const native = machine.handle;
          const recorded = yield* statusWithDisks(native);

          if (recorded === "running") {
            return;
          }

          if (recorded === "missing") {
            return yield* missing(traits.runtime, machine);
          }

          // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/vm_common.rs#L1890-L1905
          if (recorded === "frozen") {
            return yield* new WrongState({
              message: `smolvm reads machine ${machine.name} ${recorded}, and doesn't start it from there`,
              machine: machine.name,
              state: recorded,
            });
          }

          yield* boot(native);
        })
      ),
      stop: Effect.fn("Smolvm.stop")((machine) =>
        Effect.flatMap(status(machine.handle), (recorded) =>
          stopped(machine.handle, recorded)
        )
      ),
      resize: Effect.fn("Smolvm.resize")((machine, to) =>
        updated(machine.handle, to)
      ),
      sizes: Effect.fn("Smolvm.sizes")((machine) => {
        const native = machine.handle;

        return Effect.flatMap(
          call(
            ["machine", "status", "--name", native, "--json"],
            `machine status ${native}`
          ),
          (ran) =>
            decodeSizes(ran.stdout).pipe(
              Effect.map(({ cpus, memory_mib, storage_gb }) => ({
                cpu: cpus,
                memoryMiB: memory_mib,
                diskGiB: storage_gb ?? defaultStorageGib,
              })),
              Effect.mapError(
                (error) =>
                  new Internal({
                    message: `smolvm machine status ${native} answered something unexpected: ${error.message}`,
                  })
              )
            )
        );
      }),
      delete: Effect.fn("Smolvm.delete")(({ handle }) =>
        handle === undefined ? Effect.void : removeNative(handle)
      ),

      exec: execIn,
    } satisfies Interface;
  });

const refused = () =>
  new CannotStart({
    message:
      "Cannot read the archive credentials; supply nonempty access key ID and secret access key files",
  });

const openArchives = Effect.fnUntraced(function* (
  settings: NonNullable<typeof SmolvmSettings.Type.archives>,
  stateDir: string
) {
  const fs = yield* FileSystem.FileSystem;

  const credential = Effect.fnUntraced(function* (file: string) {
    const text = (yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(refused))).trim();

    if (!text) {
      return yield* refused();
    }

    return Redacted.make(text);
  });

  const { endpoint, region, bucket, cacheBytes } = settings;

  return yield* makeArchives(
    {
      endpoint,
      region,
      bucket,
      cacheBytes,
      accessKeyId: yield* credential(settings.accessKeyIdFile),
      secretAccessKey: yield* credential(settings.secretAccessKeyFile),
    },
    stateDir,
    validatePack(fs)
  );
});

export const layer = (
  settings: typeof SmolvmSettings.Type,
  config: Pick<HostSettings, "stateDir" | "publishAddress">,
  lock = boxLock
): Layer.Layer<
  Runtime,
  HostError | CannotStart,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
  Layer.effect(
    Runtime,
    Effect.gen(function* () {
      yield* aloneOnBox(lock);

      return yield* make(
        {
          prefix: settings.prefix,
          publishAddress: config.publishAddress,
          ramBudgetMib: ramBudget(Math.floor(totalmem() / mib)),
          stateDir: config.stateDir,
        },
        {
          uid: process.getuid?.(),
          ended: processEnded,
          firstAclHolder: yield* Acl.firstAclHolder,
        },
        settings.archives === undefined
          ? undefined
          : yield* openArchives(settings.archives, config.stateDir)
      );
    })
  );
