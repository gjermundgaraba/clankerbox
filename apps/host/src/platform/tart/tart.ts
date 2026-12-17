import { homedir } from "node:os";
import path from "node:path";

import {
  Capacity,
  formatGib,
  formatCpu,
  formatMib,
  Internal,
  Unsizable,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import type { Path, Scope } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import {
  lastLines,
  atLeast,
  CannotStart,
  changes,
  Handle,
  inTime,
  missing,
  missingCopy,
  Runtime,
  timeoutFail,
} from "../../runtime.ts";
import type {
  Held,
  Identity,
  Interface,
  Origin,
  MachineState,
  Observed,
  Sizes,
  Sizing,
  SharedCopies,
  Target,
} from "../../runtime.ts";
import type { HostSettings } from "../../settings.ts";
import { allotted, inUse } from "../../usage.ts";
import {
  ArchiveSettings,
  openArchives,
  bounded,
} from "../archives/archives.ts";
import { cliIn, expect, files } from "../process.ts";
import * as Home from "./home.ts";
import * as Imports from "./imports.ts";
import * as Launchd from "./launchd.ts";
import * as Locks from "./locks.ts";
import { names, tartRuns } from "./runs.ts";
import { diskGiBOf, traits } from "./traits.ts";

export const TartSettings = Schema.Struct({
  binary: Schema.String,
  archives: Schema.optionalKey(ArchiveSettings),
});

export interface Settings {
  readonly binary: string;
  readonly hostId: string;
  readonly stateDir: string;
  readonly uid: number | undefined;
  readonly tartHome: string | undefined;
}

const softnet = "--net-softnet-block=@host";

const vmLimit = 2;

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMStorageHelper.swift#L147
const limitRefusal = "The number of VMs exceeds the system limit";

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L302
// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L318
const shrinkRefusal = "should be larger than the current disk size";

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMConfig.swift#L167
// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMConfig.swift#L181
const minimumRefusal = "at minimum (requested";

class Unreadable extends Schema.TaggedError<
  Unreadable,
  { readonly brand: unique symbol }
>()("Unreadable", {
  message: Schema.String,
}) {}

const unreadFails = <A>(
  read: Effect.Effect<A, Internal | Unreadable>
): Effect.Effect<A, Internal> =>
  Effect.catchTag(read, "Unreadable", ({ message }) =>
    Effect.fail(new Internal({ message }))
  );

const bootWait = Duration.minutes(3);

const probePause = Duration.seconds(1);

const startWait = Duration.minutes(1);

const startPause = Duration.millis(100);

const shutdownWait = Duration.minutes(1);

const forcedStopWait = Duration.seconds(10);

const settleWait = Duration.seconds(30);

export const settleScript = [
  "set -eu",
  `root=\${CLANKERBOX_ROOT-}`,
  `"$root/bin/date" -u "$1" >/dev/null`,
  `"$root/usr/sbin/networksetup" -listallnetworkservices | while IFS= read -r service; do`,
  `  case $service in "An asterisk"*) continue ;; esac`,
  `  service=\${service#\\*}`,
  `  if ! "$root/usr/sbin/networksetup" -getdnsservers "$service" | grep -Eq '^[0-9A-Fa-f.:]+$'; then`,
  `    "$root/usr/sbin/networksetup" -setdnsservers "$service" 1.1.1.1 9.9.9.9`,
  "  fi",
  "done",
].join("\n");

const stopPause = Duration.millis(500);

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/Network/Softnet.swift#L86
// https://github.com/openai/tart/blob/2.42.0/Sources/tart/Utils.swift#L30
const searchPath = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const environment = (settings: Pick<Settings, "tartHome">) => ({
  PATH: searchPath,
  HOME: homedir(),
  TART_HOME: settings.tartHome,
});

export const machineName = (host: string, machine: Identity): Handle =>
  Handle.make(`cbx-${host}-m-${machine.name}-${machine.instance.slice(0, 8)}`);

export const copyName = (host: string, copy: Identity): Handle =>
  Handle.make(`cbx-${host}-c-${copy.instance}`);

export const jobsDir = (stateDir: string): string =>
  path.join(stateDir, "launchd");

const program = (binary: string, vm: string): readonly string[] => [
  binary,
  "run",
  "--no-graphics",
  softnet,
  vm,
];

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L302
export const diskGb = (diskGiB: number): number =>
  Math.ceil((diskGiB * 1024 ** 3) / 1e9);

const checkSize: Interface["checkSize"] = ({ cpu, memoryMiB, diskGiB }) =>
  cpu > 0xff_ff_ff_ff || memoryMiB > 0xff_ff_ff_ff || diskGiB > 0xff_ff_ff_ff
    ? new Unsizable({
        message: "the requested allocation exceeds Tart's numeric limits",
      })
    : undefined;

const xml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const plist = (job: {
  readonly label: string;
  readonly program: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly log: string;
}): string =>
  [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${xml(job.label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...job.program.map((argument) => `    <string>${xml(argument)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(job.environment).flatMap(([key, value]) =>
      value === undefined
        ? []
        : [`    <key>${xml(key)}</key>`, `    <string>${xml(value)}</string>`]
    ),
    `  </dict>`,
    `  <key>RunAtLoad</key>`,
    `  <false/>`,
    `  <key>KeepAlive</key>`,
    `  <false/>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${xml(job.log)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${xml(job.log)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L4
const decodeInfo = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      CPU: Schema.Int,
      Memory: Schema.Int,
      Disk: Schema.NullOr(Schema.Int),
    })
  )
);

const sizeFlags = ({ cpu, memoryMiB, diskGiB }: Sizing): readonly string[] => [
  ...(cpu === undefined ? [] : ["--cpu", String(cpu)]),
  ...(memoryMiB === undefined ? [] : ["--memory", String(memoryMiB)]),
  ...(diskGiB === undefined ? [] : ["--disk-size", String(diskGb(diskGiB))]),
];

export const minimumVersion = "2.42.0";

export const testedVersion = "2.42.0";

const release = /^\d+\.\d+\.\d+$/u;

export const supported = (reported: string): boolean =>
  atLeast(minimumVersion)(reported) && atLeast(reported)(testedVersion);

const releases = (floor: string, tested: string): string =>
  floor === tested
    ? `Tart ${floor} alone, the release`
    : `Tart ${floor} to ${tested}, the releases`;

export const qualified = releases(minimumVersion, testedVersion);

const refusal = (binary: string, reported: string): string =>
  `${binary} reports version "${reported}", ${release.test(reported) ? "" : "which names no Tart release, "}and this host runs ${qualified} it was qualified on, as it reads Tart's own VM directories and processes: install Tart ${testedVersion} and set runtime.tart.binary to its tart executable`;

const twoDigits = (value: number) => String(value).padStart(2, "0");

export const macosDateArgument = (now: DateTime.Utc): string => {
  const { year, month, day, hour, minute, second } = DateTime.toPartsUtc(now);

  return `${[month, day, hour, minute].map(twoDigits).join("")}${year}.${twoDigits(second)}`;
};

const ended = (job: Launchd.Job | undefined, target: string): string => {
  if (job === undefined) {
    return `ended, and launchd no longer holds ${target}`;
  }

  return job._tag === "exited" && job.lastExit !== undefined
    ? `exited ${job.lastExit}`
    : "ended before launchd recorded its exit";
};

export const make = (
  settings: Settings,
  open?: Imports.Open
): Effect.Effect<
  Interface,
  HostError | CannotStart,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = Home.make(fs, settings.tartHome);
    const env = environment(settings);
    const { run } = yield* cliIn(env);
    const inGuest = yield* cliIn(env, { detached: false });
    const jobs = jobsDir(settings.stateDir);

    if (settings.uid === undefined) {
      return yield* new CannotStart({
        message: "a Tart host runs on macOS, as a user",
      });
    }

    const domain = `gui/${settings.uid}`;
    const vmOf = (machine: Identity) => machineName(settings.hostId, machine);

    const copyVm = (copy: Identity) => copyName(settings.hostId, copy);

    const tart = (args: readonly string[], what: string) =>
      run(settings.binary, args, `tart ${what}`);

    const tartExec = (vm: string, command: readonly string[]) =>
      inGuest.run(settings.binary, ["exec", vm, ...command], `tart exec ${vm}`);

    const call = (
      args: readonly string[],
      what: string,
      ok?: readonly number[]
    ) =>
      Effect.flatMap(tart(args, what), (ran) =>
        expect(ran, `tart ${what}`, ok)
      );

    const launchctl = (
      args: readonly string[],
      what: string,
      ok?: readonly number[]
    ) =>
      Effect.flatMap(run("/bin/launchctl", args, `launchctl ${what}`), (ran) =>
        expect(ran, `launchctl ${what}`, ok)
      );

    const reported = (yield* call(["--version"], "--version")).stdout.trim();

    if (!supported(reported)) {
      return yield* new CannotStart({
        message: refusal(settings.binary, reported),
      });
    }

    const job = (vm: string) => ({
      target: `${domain}/${vm}`,
      plist: path.join(jobs, `${vm}.plist`),
      log: path.join(jobs, `${vm}.log`),
    });

    const writeJob = (vm: string) => {
      const { plist: file, log } = job(vm);

      return files(
        `couldn't write ${file}`,
        fs.writeFileString(
          file,
          plist({
            label: vm,
            program: program(settings.binary, vm),
            environment: env,
            log,
          }),
          { mode: 0o600 }
        )
      );
    };

    const logOf = (vm: string) =>
      fs.readFileString(job(vm).log).pipe(Effect.orElseSucceed(() => ""));

    const jobRead = (vm: string) =>
      Effect.gen(function* () {
        const { target } = job(vm);

        const ran = yield* launchctl(
          ["print", target],
          `print ${target}`,
          [0, 113]
        );

        if (ran.exitCode === 113) {
          return undefined;
        }

        return yield* Effect.mapError(
          Effect.fromResult(Launchd.parse(ran.stdout)),
          (unread) =>
            new Unreadable({
              message: `launchctl print ${target} printed ${unread}, as a macOS other than ${Launchd.capturedOn}, which this release read launchd's jobs on, may: run a clankerbox release qualified on this macOS. It printed: ${lastLines(ran.stdout)}`,
            })
        );
      });

    const jobOf = (vm: string) => unreadFails(jobRead(vm));

    const lockFiles = (vms: readonly string[]) =>
      Effect.gen(function* () {
        const paths = vms.map((vm) => home.runLock(vm));
        const what = `${Locks.reader} reading the VMs' locks`;

        const ran = yield* expect(
          yield* run(Locks.reader, Locks.readerArguments(paths), what),
          what
        );

        const read = yield* Effect.mapError(
          Effect.fromResult(Locks.holders(paths, ran.stdout)),
          (why) => new Internal({ message: `${what}: ${why}` })
        );

        return new Map(vms.map((vm, at) => [vm, read[at] ?? 0]));
      });

    yield* Effect.mapError(
      lockFiles([]),
      ({ message }) =>
        new CannotStart({
          message: `a Tart host reads which VMs run from the locks Tart holds, with macOS's own ${Locks.reader}, and it couldn't: ${message}`,
        })
    );

    const processList = Effect.flatMap(
      run("/bin/ps", ["-axww", "-o", "pid=,ucomm=,args="], "ps"),
      (ran) => expect(ran, "ps")
    );

    const onTheMac = Effect.map(processList, ({ stdout }) =>
      tartRuns(stdout, settings.binary)
    );

    const runsWith = (vm: string, holder: number) =>
      holder === 0
        ? Effect.map(jobRead(vm), (read) => read?._tag === "running")
        : Effect.succeed(true);

    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L52
    const running = (vm: string) =>
      unreadFails(
        Effect.flatMap(lockFiles([vm]), (held) =>
          runsWith(vm, held.get(vm) ?? 0)
        )
      );

    const stateWith = (
      vm: string,
      holder: number
    ): Effect.Effect<MachineState, Internal | Unreadable> =>
      Effect.gen(function* () {
        if (!(yield* home.countsAsVm(vm))) {
          return "missing";
        }

        return (yield* runsWith(vm, holder)) ? "running" : "stopped";
      });

    const state = (vm: string) =>
      unreadFails(
        Effect.flatMap(lockFiles([vm]), (held) =>
          stateWith(vm, held.get(vm) ?? 0)
        )
      );

    const states = (machines: readonly Target[]) =>
      Effect.gen(function* () {
        const held = yield* lockFiles(machines.map(({ handle }) => handle));

        const seen = yield* Effect.forEach(
          machines,
          (machine) =>
            Effect.map(
              stateWith(machine.handle, held.get(machine.handle) ?? 0).pipe(
                Effect.catchTag("Unreadable", ({ message }) =>
                  Effect.as(Effect.logWarning(message), "unknown" as const)
                )
              ),
              (read) => [machine.name, read] as const
            ),
          { concurrency: "unbounded" }
        );

        return new Map(seen) satisfies Observed;
      });

    const counted = (machines: readonly Held[]) =>
      Effect.gen(function* () {
        const ours = machines.map((each) => ({
          booting: each._tag === "booting",
          vm: each.machine.handle ?? vmOf(each.machine),
        }));

        const held = yield* lockFiles(ours.map(({ vm }) => vm));
        const onMac = yield* onTheMac;

        return new Set([
          ...ours.flatMap(({ booting, vm }) =>
            booting || (held.get(vm) ?? 0) !== 0 ? [vm] : []
          ),
          ...onMac.map(
            (each) =>
              ours.find(({ vm }) => names(each, vm))?.vm ??
              `tart run pid ${each.pid}`
          ),
        ]);
      });

    const ready = (machine: Target) => {
      const vm = machine.handle;
      const { target } = job(vm);

      const probe = Effect.gen(function* () {
        if ((yield* tartExec(vm, ["true"])).exitCode === 0) {
          return true;
        }

        const read = yield* jobOf(vm);

        if (read?._tag === "running") {
          return false;
        }

        const output = yield* logOf(vm);

        if (output.includes(limitRefusal)) {
          return yield* new Capacity({
            message: `Apple's limit of ${vmLimit} running macOS VMs per Mac refused ${machine.name}: ${lastLines(output)}`,
          });
        }

        return yield* new Internal({
          message: `tart run for ${machine.name} ${ended(read, target)}: ${lastLines(output)}`,
        });
      });

      return probe.pipe(
        Effect.repeat({
          until: (answered) => answered,
          schedule: Schedule.spaced(probePause),
        }),
        timeoutFail(
          bootWait,
          () =>
            new Internal({
              message: `${machine.name}'s guest agent didn't answer tart exec within ${Duration.format(bootWait)} of its start`,
            })
        ),
        Effect.asVoid
      );
    };

    const settled = (machine: Target) =>
      Effect.gen(function* () {
        const vm = machine.handle;
        const stamp = macosDateArgument(yield* DateTime.now);

        yield* expect(
          yield* tartExec(vm, [
            "sudo",
            "-n",
            "/bin/sh",
            "-c",
            settleScript,
            "clankerbox-settle",
            stamp,
          ]),
          `tart exec ${vm} setting the guest's clock and resolvers`
        );
      }).pipe(
        timeoutFail(
          settleWait,
          () =>
            new Internal({
              message: `${machine.name}'s guest didn't take the host's clock and resolvers within ${Duration.format(settleWait)}`,
            })
        )
      );

    const halted = (vm: string, wait: Duration.Duration) =>
      running(vm).pipe(
        Effect.repeat({
          until: (runs) => !runs,
          schedule: Schedule.spaced(stopPause),
        }),
        Effect.timeoutOption(wait),
        Effect.map(Option.isSome)
      );

    const forceStop = (vm: string) =>
      Effect.gen(function* () {
        yield* call(["stop", "--timeout", "0", vm], `stop ${vm}`, [0, 2]);

        if (!(yield* halted(vm, forcedStopWait))) {
          return yield* new Internal({
            message: `${vm} still runs ${Duration.format(forcedStopWait)} after tart stop --timeout 0`,
          });
        }
      });

    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Run.swift#L617-L622
    const started = (vm: string, since: number) => {
      const socket = path.join(home.directory(vm), "control.sock");

      const look = Effect.gen(function* () {
        const info = yield* Effect.option(fs.stat(socket));

        if (
          Option.isSome(info) &&
          Option.exists(info.value.mtime, (at) => at.getTime() >= since)
        ) {
          return true;
        }

        return (yield* jobOf(vm))?._tag !== "running";
      });

      return look.pipe(
        Effect.repeat({
          until: (done) => done,
          schedule: Schedule.spaced(startPause),
        }),
        Effect.timeoutOption(startWait),
        Effect.asVoid
      );
    };

    const launch = (machine: Target) =>
      Effect.gen(function* () {
        const vm = machine.handle;
        const { target, plist: file, log } = job(vm);

        yield* files(
          `couldn't empty ${log}`,
          fs.writeFileString(log, "", { mode: 0o600 })
        );
        yield* writeJob(vm);

        const loaded = yield* jobOf(vm);

        const stale =
          loaded?._tag === "exited" &&
          loaded.program.join("\n") !== program(settings.binary, vm).join("\n");

        if (stale) {
          yield* launchctl(["bootout", target], `bootout ${vm}`);
        }

        if (stale || loaded === undefined) {
          yield* launchctl(["bootstrap", domain, file], `bootstrap ${vm}`);
        }

        const since = (yield* Clock.currentTimeMillis) - 1000;

        yield* launchctl(["kickstart", target], `kickstart ${vm}`);
        yield* started(vm, since);
      });

    const booted = (machine: Target) =>
      Effect.andThen(launch(machine), ready(machine));

    const boot = (machine: Target) =>
      Effect.andThen(booted(machine), settled(machine));

    const stop = (machine: Target) =>
      Effect.gen(function* () {
        const vm = machine.handle;
        const observed = yield* state(vm);

        if (observed !== "running") {
          return;
        }

        const shutdown = Effect.andThen(
          Effect.ignore(
            tartExec(vm, ["sudo", "-n", "/sbin/shutdown", "-h", "now"])
          ),
          Effect.never
        );

        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const stopped = yield* Effect.raceFirst(
              halted(vm, shutdownWait),
              shutdown
            );

            if (!stopped) {
              yield* Effect.logWarning(
                `stop ${machine.name}: the guest didn't shut down within ${Duration.format(shutdownWait)}; forcing it off`
              );
              yield* forceStop(vm);
            }
          })
        );
      });

    const deleteVm = (vm: string) =>
      Effect.gen(function* () {
        const first = yield* tart(["delete", vm], `delete ${vm}`);

        if (first.exitCode === 1) {
          yield* forceStop(vm);
          yield* call(["delete", vm], `delete ${vm}`, [0, 2]);
        } else {
          yield* expect(first, `tart delete ${vm}`, [0, 2]);
        }
      });

    const inactive = (vm: string, includeRuns = false) =>
      Effect.gen(function* () {
        const { stdout } = yield* processList;

        if (
          (includeRuns &&
            tartRuns(stdout, settings.binary).some((process) =>
              names(process, vm)
            )) ||
          stdout
            .split("\n")
            .some(
              (line) =>
                / (?:clone|export|import) .+/u.exec(line)?.[0].includes(vm) ===
                true
            )
        ) {
          return yield* new Internal({
            message: `A Tart command using ${vm} is still running`,
          });
        }
      });

    const removed = (vm: string) =>
      Effect.gen(function* () {
        const { target, plist: file, log } = job(vm);

        yield* inactive(vm);
        yield* deleteVm(vm);

        yield* launchctl(["bootout", target], `bootout ${vm}`, [0, 3]);

        for (const leftover of [file, log]) {
          yield* files(
            `couldn't remove ${leftover}`,
            fs.remove(leftover, { force: true })
          );
        }
      });

    // A whole-GB --disk-size can be smaller than the current ASIF disk in bytes. Tart refuses shrinks:
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L318-L335
    const unchangedDisk = (
      vm: string,
      sizes: Sizes,
      flags: readonly string[]
    ) =>
      Effect.gen(function* () {
        const at = flags.indexOf("--disk-size");

        if (at === -1) {
          return flags;
        }

        const ran = yield* call(["get", vm, "--format", "json"], `get ${vm}`);

        const { Disk } = yield* decodeInfo(ran.stdout).pipe(
          Effect.mapError(
            (error) =>
              new Internal({
                message: `tart get ${vm} answered something unexpected: ${error.message}`,
              })
          )
        );

        return Disk !== null && diskGiBOf(Disk) === sizes.diskGiB
          ? [...flags.slice(0, at), ...flags.slice(at + 2)]
          : flags;
      });

    const set = (machine: Target, sizes: Sizes, asked: readonly string[]) =>
      Effect.gen(function* () {
        const vm = machine.handle;
        const flags = yield* unchangedDisk(vm, sizes, asked);

        if (flags.length === 0) {
          return;
        }

        const ran = yield* tart(["set", vm, ...flags], `set ${vm}`);

        if (ran.exitCode !== 0 && ran.stderr.includes(shrinkRefusal)) {
          return yield* new Unsizable({
            message: `machine ${machine.name}'s disk of ${formatGib(sizes.diskGiB)} is below the disk Tart holds for it, and Tart only grows a disk: ${lastLines(ran.stderr)}`,
          });
        }

        if (ran.exitCode !== 0 && ran.stderr.includes(minimumRefusal)) {
          return yield* new Unsizable({
            message: `machine ${machine.name}'s ${formatCpu(sizes.cpu)} and ${formatMib(sizes.memoryMiB)} are below what its guest takes: ${lastLines(ran.stderr)}`,
          });
        }

        yield* expect(ran, `tart set ${vm}`);
      });

    const clone = (from: string, into: string) =>
      Effect.asVoid(call(["clone", from, into], `clone ${from} ${into}`));

    const launchClone = Effect.fnUntraced(function* (
      machine: Identity & Sizes,
      sizes: readonly string[]
    ) {
      const made = { ...machine, handle: vmOf(machine) };
      yield* set(made, machine, ["--random-serial", ...sizes]);
      yield* boot(made);

      const { cpu, memoryMiB, diskGiB } = machine;

      return { handle: made.handle, sizes: { cpu, memoryMiB, diskGiB } };
    });

    const checkCopy = (copy: Target) =>
      Effect.flatMap(home.countsAsVm(copy.handle), (present) =>
        present ? Effect.void : missingCopy(traits.runtime, copy)
      );

    const made = (machine: Identity & Sizes, origin: Origin) =>
      Effect.gen(function* () {
        if (origin._tag === "copy") {
          yield* checkCopy(origin.copy);
          yield* clone(origin.copy.handle, vmOf(machine));

          return yield* launchClone(
            machine,
            sizeFlags(changes(origin.copy, machine))
          );
        }

        yield* clone(origin.image, vmOf(machine));

        return yield* launchClone(machine, sizeFlags(machine));
      });

    yield* files(
      `couldn't create ${jobs}`,
      fs.makeDirectory(jobs, { recursive: true, mode: 0o700 })
    );

    const requireStopped = Effect.fnUntraced(function* (machine: Target) {
      const observed = yield* state(machine.handle);

      if (observed === "missing") {
        return yield* missing(traits.runtime, machine);
      }

      if (observed !== "stopped") {
        return yield* new WrongState({
          message: `Tart reads machine ${machine.name} ${observed}, and publishes only a stopped builder`,
          machine: machine.name,
          state: observed,
        });
      }
    });

    const share = Effect.fnUntraced(function* (connect: Imports.Open) {
      const { storage, source, publish } = yield* Imports.make(
        connect,
        settings.hostId,
        home,
        reported,
        run,
        call,
        (vm) => inactive(vm, true)
      );

      return {
        scope: storage.scope,
        remove: storage.remove,
        probe: (copy) => Effect.flatMap(source(copy), storage.probe),
        publish: (machine, output, progress) =>
          Effect.andThen(
            requireStopped(machine).pipe(inTime("Tart builder state")),
            publish(machine, output, progress)
          ),
        make: Effect.fnUntraced(function* (machine, copy, _port, progress) {
          yield* storage.acquire(yield* source(copy), progress).pipe(
            Effect.flatMap((vm) => clone(vm, vmOf(machine)).pipe(bounded)),
            Effect.scoped
          );

          return yield* launchClone(machine, sizeFlags(machine)).pipe(
            Effect.catchTag("Capacity", () =>
              Effect.fail(
                new Internal({
                  message: `Apple's limit of ${vmLimit} running macOS VMs refused ${machine.name}. Stop a VM on this Mac and retry.`,
                })
              )
            ),
            bounded
          );
        }),
      } satisfies SharedCopies;
    });

    return {
      ...(open === undefined ? {} : { shared: yield* share(open) }),
      version: reported,
      checkSize,
      reach: {
        _tag: "relayed",
        dial: (machine) =>
          inGuest.dial(settings.binary, [
            "exec",
            "-i",
            machine.handle,
            "nc",
            "127.0.0.1",
            "22",
          ]),
      },
      admission: {
        admit: Effect.fn("Tart.admit")(({ action, machine, machines }) =>
          Effect.gen(function* () {
            const runs = yield* counted(machines);

            if (runs.size > vmLimit) {
              return yield* new Capacity({
                message: `${action} ${machine.name} would run ${runs.size} macOS VMs on this Mac, and Apple allows ${vmLimit}: ${[...runs].toSorted().join(", ")}`,
              });
            }
          })
        ),
      },
      traits,
      find: Effect.fn("Tart.find")(function* (machine) {
        const handle = vmOf(machine);

        yield* inactive(handle);

        if (yield* home.countsAsVm(handle)) {
          return handle;
        }

        const { plist: file, log } = job(handle);

        for (const leftover of [file, log]) {
          if (yield* files(`couldn't check ${leftover}`, fs.exists(leftover))) {
            return handle;
          }
        }

        return undefined;
      }),
      derivedCopyHandle: copyVm,
      checkCopy,
      observe: Effect.fn("Tart.observe")(states),
      capacity: Effect.fn("Tart.capacity")((machines) =>
        Effect.gen(function* () {
          const used = yield* inUse(machines, states);

          return [
            {
              resource: "runningVms" as const,
              limit: vmLimit,
              used: (yield* counted(machines)).size,
            },
            ...allotted(used.running, used.unread),
          ];
        })
      ),
      make: Effect.fn("Tart.make")(made),
      start: Effect.fn("Tart.start")((machine) =>
        Effect.gen(function* () {
          const observed = yield* state(machine.handle);

          if (observed === "missing") {
            return yield* missing(traits.runtime, machine);
          }

          if (observed === "stopped") {
            yield* boot(machine);
          }

          if (observed === "running") {
            yield* settled(machine);
          }
        })
      ),
      stop: Effect.fn("Tart.stop")(stop),
      delete: Effect.fn("Tart.delete")((machine) =>
        machine.handle === undefined ? Effect.void : removed(machine.handle)
      ),

      publish: Effect.fn("Tart.publish")(function* (machine, copy) {
        yield* requireStopped(machine);
        const handle = copyVm(copy);
        yield* clone(machine.handle, handle);

        return handle;
      }),
      resize: Effect.fn("Tart.resize")((machine, to) =>
        set(machine, to, sizeFlags(to))
      ),
      sizes: Effect.fn("Tart.sizes")((machine) => {
        const vm = machine.handle;

        return Effect.flatMap(
          call(["get", vm, "--format", "json"], `get ${vm}`),
          (ran) =>
            decodeInfo(ran.stdout).pipe(
              Effect.map(({ CPU, Memory, Disk }) => ({
                cpu: CPU,
                memoryMiB: Memory,
                diskGiB: Disk === null ? undefined : diskGiBOf(Disk),
              })),
              Effect.mapError(
                (error) =>
                  new Internal({
                    message: `tart get ${vm} answered something unexpected: ${error.message}`,
                  })
              )
            )
        );
      }),
      deleteCopy: Effect.fn("Tart.deleteCopy")((copy) =>
        Effect.andThen(
          inactive(copy.handle),
          Effect.asVoid(
            call(["delete", copy.handle], `delete ${copy.handle}`, [0, 2])
          )
        )
      ),
      exec: Effect.fn("Tart.exec")((machine, { argv, stdin }) => {
        const vm = machine.handle;

        return inGuest.exec(
          settings.binary,
          ["exec", "-i", vm, "sudo", "-n", "--", ...argv],
          stdin,
          `tart exec ${vm}`
        );
      }),
    } satisfies Interface;
  });

export const layer = (
  { binary, archives }: typeof TartSettings.Type,
  config: Pick<HostSettings, "id" | "stateDir">
): Layer.Layer<
  Runtime,
  HostError | CannotStart,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
  Layer.effect(
    Runtime,
    make(
      {
        binary,
        hostId: config.id,
        stateDir: config.stateDir,
        uid: process.getuid?.(),
        tartHome: process.env["TART_HOME"],
      },
      archives === undefined
        ? undefined
        : (local) => openArchives(archives, config.stateDir, local)
    )
  );
