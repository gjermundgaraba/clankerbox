import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { Step } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import type { HostError } from "@gjermundgaraba/clankerbox-sdk";
import {
  chmod,
  mkdir,
  outputOf,
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Logger,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import * as Operations from "../../../src/operations.ts";
import {
  copyName,
  diskGb,
  environment,
  jobsDir,
  machineName,
  make,
  plist,
  supported,
} from "../../../src/platform/tart/tart.ts";
import type { Settings } from "../../../src/platform/tart/tart.ts";
import { diskGiBOf } from "../../../src/platform/tart/traits.ts";
import { Runtime } from "../../../src/runtime.ts";
import type {
  Identity,
  Interface,
  Origin,
  Sized,
  Sizes,
} from "../../../src/runtime.ts";
import { binary, scriptedMac } from "../../scripted-mac.ts";
import type { ScriptedMac } from "../../scripted-mac.ts";
import { scripted } from "../../scripted.ts";
import { admitOn, eventually } from "../../support.ts";

const failure = (error: HostError) => [error._tag, error.message];

const vmFor = (ref: Identity & Sizes): Sized => ({
  ...ref,
  handle: machineName("mac", ref),
});

const copyFor = (ref: Identity & Sizes): Sized => ({
  ...ref,
  handle: copyName("mac", ref),
});

const machineOn = (name: string) =>
  vmFor({
    name,
    instance: `${name.length.toString(16).padStart(2, "0")}23456789abcdef0123456789abcdef`,
    cpu: 4,
    memoryMiB: 8192,
    diskGiB: 60,
  });

const fromImage = (image: string): Origin => ({ _tag: "image", image });

const fromCopy = (copy: Sized): Origin => ({
  _tag: "copy",
  copy,
});

const snapOf = () =>
  copyFor({
    name: "snap",
    instance: "fedcba9876543210fedcba9876543210",
    cpu: 4,
    memoryMiB: 8192,
    diskGiB: 60,
  });

const runtimeOn = (options?: {
  readonly settings?: Partial<Settings>;
  readonly binary?: string;
}) =>
  Effect.gen(function* () {
    const mac = scriptedMac(
      path.join(yield* scratch, "state"),
      options?.binary
    );

    mac.vms.set("base", "stopped");

    const runtime: Interface = yield* make({
      ...mac.settings,
      ...options?.settings,
    }).pipe(Effect.provide(mac.spawner.layer));

    return { mac, runtime };
  });

const operationsOn = (runtime: Interface) =>
  Operations.make({ id: "mac", bases: new Map([["macos", "base"]]) }).pipe(
    Effect.provideService(Runtime, runtime)
  );

const finishOn =
  (operations: Effect.Success<ReturnType<typeof operationsOn>>) =>
  (
    id: string,
    sequence: number,
    step: Extract<Step, { _tag: "make" | "remove" | "deleteCopy" }>
  ) =>
    Effect.andThen(
      operations.run({
        id,
        boot: operations.boot,
        scope:
          step._tag === "deleteCopy"
            ? { resource: "copy", name: step.copy.name }
            : { resource: "machine", name: step.machine.name },
        sequence,
        step,
      }),
      eventually(operations.wait(id), ({ status }) => status !== "running")
    );

const calls = (mac: ScriptedMac) =>
  mac.spawner.calls
    .slice(1)
    .map((call) =>
      [
        call.file === mac.settings.binary ? "tart" : path.basename(call.file),
        ...call.args,
      ].join(" ")
    )
    .filter(
      (line) =>
        !line.startsWith("launchctl print") &&
        !line.startsWith("ps ") &&
        !line.startsWith("perl ")
    );

const vmOf = (machine: Identity) => machineName("mac", machine);

const tags = (xml: string) => xml.replaceAll(/>\s+</gu, "><").trim();

const launchctlPrint = (name: string) =>
  readFileSync(new URL(`launchctl/${name}.txt`, import.meta.url), "utf-8");

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "Tart's settle command uses the current UTC clock and sets public resolvers only on network services that name none",
    () =>
      Effect.gen(function* () {
        const root = yield* scratch;
        const called = path.join(root, "calls");

        yield* mkdir(path.join(root, "bin"));
        yield* mkdir(path.join(root, "usr", "sbin"));
        yield* write(
          path.join(root, "bin", "date"),
          `#!/bin/sh\necho "date $*" >>"${called}"\n`
        );
        yield* write(
          path.join(root, "usr", "sbin", "networksetup"),
          [
            "#!/bin/sh",
            `echo "networksetup $*" >>"${called}"`,
            "case $1 in",
            "  -listallnetworkservices) printf '%s\\n' 'An asterisk (*) denotes that a network service is disabled.' Ethernet 'Wi-Fi' '*Thunderbolt Bridge' 'USB 10/100/1000 LAN' ;;",
            "  -getdnsservers) case $2 in",
            "    Wi-Fi) printf '%s\\n' 8.8.8.8 2001:4860:4860::8888 ;;",
            '    *) echo "There aren\'t any DNS Servers set on $2." ;;',
            "  esac ;;",
            "esac",
            "",
          ].join("\n")
        );
        yield* chmod(path.join(root, "bin", "date"), 0o755);
        yield* chmod(path.join(root, "usr", "sbin", "networksetup"), 0o755);

        const { runtime } = yield* runtimeOn();

        if (runtime.settle === undefined) {
          return yield* Effect.die("Tart has no settle command");
        }

        yield* TestClock.setTime(Date.UTC(2026, 0, 2, 3, 4, 5));
        expect((yield* runtime.settle).argv.at(-1)).toBe("010203042026.05");

        yield* TestClock.setTime(Date.UTC(2026, 11, 31, 23, 59, 59));
        const [file, ...args] = (yield* runtime.settle).argv;

        const ran = yield* outputOf(file, args, {
          env: { CLANKERBOX_ROOT: root },
          extendEnv: true,
        });

        expect(ran.code, ran.stderr).toBe(0);
        expect((yield* read(called)).trim().split("\n")).toStrictEqual([
          "date -u 123123592026.59",
          "networksetup -listallnetworkservices",
          "networksetup -getdnsservers Ethernet",
          "networksetup -setdnsservers Ethernet 1.1.1.1 9.9.9.9",
          "networksetup -getdnsservers Wi-Fi",
          "networksetup -getdnsservers Thunderbolt Bridge",
          "networksetup -setdnsservers Thunderbolt Bridge 1.1.1.1 9.9.9.9",
          "networksetup -getdnsservers USB 10/100/1000 LAN",
          "networksetup -setdnsservers USB 10/100/1000 LAN 1.1.1.1 9.9.9.9",
        ]);
      }).pipe(Effect.provide(TestClock.layer()))
  );

  it("native names carry the host ID, the kind and the instance, and disk sizes round up to GB", () => {
    const ref = { name: "dev", instance: "0123456789abcdef0123456789abcdef" };

    expect(machineName("mac", ref)).toBe("cbx-mac-m-dev-01234567");
    expect(copyName("mac", ref)).toBe(
      "cbx-mac-c-0123456789abcdef0123456789abcdef"
    );
    expect([diskGb(1), diskGb(46), diskGb(47), diskGb(50)]).toStrictEqual([
      2, 50, 51, 54,
    ]);
  });

  it.effect("a Tart host refuses to start with no user to run as", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        runtimeOn({ settings: { uid: undefined } })
      );

      expect(refused).toMatchObject({
        _tag: "CannotStart",
        message: "a Tart host runs on macOS, as a user",
      });
    })
  );

  it.effect(
    "Tart from 2.42.0 to the release last qualified, 2.42.0, is required, and any other is refused at startup",
    () =>
      Effect.gen(function* () {
        expect(["2.42.0"].map(supported)).toStrictEqual([true]);
        expect(
          ["2.42.1", "2.43.0", "2.100.0", "10.0.0"].map(supported)
        ).toStrictEqual([false, false, false, false]);
        expect(
          ["2.41.1", "2.41.0", "2.40.1", "2.9.0", "1.99.0"].map(supported)
        ).toStrictEqual([false, false, false, false, false]);
        expect(
          ["2.42", "2.42.0-rc1", "v2.42.0", "dev", ""].map(supported)
        ).toStrictEqual([false, false, false, false, false]);

        const mac = scriptedMac(path.join(yield* scratch, "state"));

        const refusals = yield* Effect.forEach(
          ["2.41.1", "2.42.1", "dev", "v2.42.0", "2.42.0-rc1"],
          (version) =>
            Effect.scoped(make(mac.settings)).pipe(
              Effect.flip,
              Effect.provide(
                Layer.merge(
                  NodeServices.layer,
                  scripted((call) =>
                    call.args[0] === "--version"
                      ? { stdout: `${version}\n` }
                      : undefined
                  ).layer
                )
              ),
              Effect.map((error) => [error._tag, error.message])
            )
        );

        const runs =
          "and this host runs Tart 2.42.0 alone, the release it was qualified on, as it reads Tart's own VM directories and processes: install Tart 2.42.0 and set runtime.tart.binary to its tart executable";

        expect(refusals).toStrictEqual([
          ["CannotStart", `${binary} reports version "2.41.1", ${runs}`],
          ["CannotStart", `${binary} reports version "2.42.1", ${runs}`],
          [
            "CannotStart",
            `${binary} reports version "dev", which names no Tart release, ${runs}`,
          ],
          [
            "CannotStart",
            `${binary} reports version "v2.42.0", which names no Tart release, ${runs}`,
          ],
          [
            "CannotStart",
            `${binary} reports version "2.42.0-rc1", which names no Tart release, ${runs}`,
          ],
        ]);
      })
  );

  it.effect(
    "a host refuses to start, naming macOS's Perl, where the lock reader doesn't run",
    () =>
      Effect.gen(function* () {
        const mac = scriptedMac(path.join(yield* scratch, "state"));

        mac.hooks.locks = () => ({
          exitCode: 127,
          stderr: "env: /usr/bin/perl: No such file or directory\n",
        });

        const refused = yield* Effect.flip(
          make(mac.settings).pipe(Effect.provide(mac.spawner.layer))
        );

        expect([refused._tag, refused.message]).toStrictEqual([
          "CannotStart",
          "a Tart host reads which VMs run from the locks Tart holds, with macOS's own /usr/bin/perl, and it couldn't: /usr/bin/perl reading the VMs' locks exited 127: env: /usr/bin/perl: No such file or directory",
        ]);
      })
  );

  it.effect(
    "a host starts by asking the configured binary its version and checking the lock reader runs, each in the environment the VM jobs get",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();

        expect(runtime.version).toBe("2.42.0");

        expect(mac.spawner.calls.map(({ file }) => file)).toStrictEqual([
          binary,
          "/usr/bin/perl",
        ]);

        for (const call of mac.spawner.calls) {
          expect(call.env).toStrictEqual({
            PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            HOME: homedir(),
            TART_HOME: mac.settings.tartHome,
          });
        }

        expect(environment({ tartHome: undefined })).toStrictEqual({
          PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
          HOME: homedir(),
          TART_HOME: undefined,
        });
      })
  );

  it.effect(
    "create writes the VM's job, clones the base with a new serial and the sizes, then boots it",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);
        const image = "ghcr.io/cirruslabs/macos-golden-gate-xcode@sha256:d764";

        mac.vms.set(image, "stopped");
        yield* runtime.make(machine, fromImage(image));

        expect(calls(mac)).toStrictEqual([
          `tart clone ${image} ${vm}`,
          `tart get ${vm} --format json`,
          `tart set ${vm} --random-serial --cpu 4 --memory 8192`,
          `launchctl bootstrap gui/501 ${path.join(jobsDir(mac.settings.stateDir), `${vm}.plist`)}`,
          `launchctl kickstart gui/501/${vm}`,
          `tart exec ${vm} true`,
        ]);

        const log = path.join(jobsDir(mac.settings.stateDir), `${vm}.log`);

        expect(
          yield* read(path.join(jobsDir(mac.settings.stateDir), `${vm}.plist`))
        ).toBe(
          plist({
            label: vm,
            program: [
              binary,
              "run",
              "--no-graphics",
              "--net-softnet-block=@host",
              vm,
            ],
            environment: environment(mac.settings),
            log,
          })
        );
        expect(yield* runtime.observe([machine])).toStrictEqual(
          new Map([[machine.name, "running"]])
        );
      })
  );

  it("a job plist names only tart, never restarts, and escapes what it holds", () => {
    expect(
      tags(
        plist({
          label: "cbx-mac-m-a-01234567",
          program: [
            "/opt/tart & co/tart",
            "run",
            "--no-graphics",
            "cbx-mac-m-a-01234567",
          ],
          environment: {
            PATH: "/usr/bin",
            HOME: "/Users/a<b>",
            TART_HOME: undefined,
          },
          log: "/state/launchd/cbx-mac-m-a-01234567.log",
        })
      )
    ).toBe(
      tags(
        [
          `<?xml version="1.0" encoding="UTF-8"?>`,
          `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
          `<plist version="1.0">`,
          `<dict>`,
          `  <key>Label</key>`,
          `  <string>cbx-mac-m-a-01234567</string>`,
          `  <key>ProgramArguments</key>`,
          `  <array>`,
          `    <string>/opt/tart &amp; co/tart</string>`,
          `    <string>run</string>`,
          `    <string>--no-graphics</string>`,
          `    <string>cbx-mac-m-a-01234567</string>`,
          `  </array>`,
          `  <key>EnvironmentVariables</key>`,
          `  <dict>`,
          `    <key>PATH</key>`,
          `    <string>/usr/bin</string>`,
          `    <key>HOME</key>`,
          `    <string>/Users/a&lt;b&gt;</string>`,
          `  </dict>`,
          `  <key>RunAtLoad</key>`,
          `  <false/>`,
          `  <key>KeepAlive</key>`,
          `  <false/>`,
          `  <key>StandardOutPath</key>`,
          `  <string>/state/launchd/cbx-mac-m-a-01234567.log</string>`,
          `  <key>StandardErrorPath</key>`,
          `  <string>/state/launchd/cbx-mac-m-a-01234567.log</string>`,
          `</dict>`,
          `</plist>`,
        ].join("\n")
      )
    );
  });

  it.effect(
    "start kickstarts a job launchd holds, without -k, and waits while the guest agent isn't up",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);
        let probes = 0;

        yield* runtime.make(machine, fromImage("base"));
        mac.vms.set(vm, "stopped");
        mac.hooks.probe = () => {
          probes += 1;

          return probes === 1
            ? { exitCode: 1, stderr: "is the Tart Guest Agent running?\n" }
            : { exitCode: 0 };
        };

        const before = calls(mac).length;

        yield* runtime.start(machine);

        expect(calls(mac).slice(before)).toStrictEqual([
          `launchctl kickstart gui/501/${vm}`,
          `tart exec ${vm} true`,
          `tart exec ${vm} true`,
        ]);
      })
  );

  it.effect(
    "starting a running VM neither boots it nor runs a guest command",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");

        yield* runtime.make(machine, fromImage("base"));

        const before = calls(mac).length;

        yield* runtime.start(machine);

        expect(calls(mac).slice(before)).toStrictEqual([]);
      })
  );

  it.effect(
    "start of a VM Tart no longer has is refused before anything is written: no job, no log",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);
        const dir = jobsDir(mac.settings.stateDir);

        const error = yield* Effect.flip(runtime.start(machine));

        expect(failure(error)).toStrictEqual([
          "Missing",
          "machine dev is missing from the tart runtime; delete it",
        ]);
        expect(calls(mac)).toStrictEqual([]);
        expect([
          existsSync(path.join(dir, `${vm}.plist`)),
          existsSync(path.join(dir, `${vm}.log`)),
        ]).toStrictEqual([false, false]);
      })
  );

  it.effect(
    "after a reboot, start bootstraps the job again from its plist",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        mac.jobs.clear();
        mac.vms.set(vm, "stopped");

        const before = calls(mac).length;

        yield* runtime.start(machine);

        expect(calls(mac).slice(before)).toStrictEqual([
          `launchctl bootstrap gui/501 ${path.join(jobsDir(mac.settings.stateDir), `${vm}.plist`)}`,
          `launchctl kickstart gui/501/${vm}`,
          `tart exec ${vm} true`,
        ]);
      })
  );

  it.effect(
    "Apple's refusal of a third VM, read from the job's log, is Capacity, and leaves its clone, which no VM count holds, to the control plane's undo",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("third");
        const vm = vmOf(machine);
        const log = path.join(jobsDir(mac.settings.stateDir), `${vm}.log`);

        mac.hooks.kickstart = (label) => {
          mac.exited.set(label, 1);
          writeFileSync(
            log,
            "The number of VMs exceeds the system limit (other running VMs: a1, a2)\n"
          );
        };

        const error = yield* Effect.flip(
          runtime.make(machine, fromImage("base"))
        );

        expect(error._tag).toBe("Capacity");
        expect(error.message).toBe(
          "Apple's limit of 2 running macOS VMs per Mac refused third: The number of VMs exceeds the system limit (other running VMs: a1, a2)"
        );
        expect(mac.vms.get(vm)).toBe("stopped");
        expect(
          (yield* runtime.capacity({ peers: [machine], booting: [] })).find(
            ({ resource }) => resource === "runningVms"
          )
        ).toMatchObject({ used: 0 });
      })
  );

  it.effect(
    "a start that meets a hand run begun after its read ends with the machine running under it, its job's run refused by Tart's lock",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        yield* runtime.stop(machine);
        mac.hooks.print = () => {
          if (!mac.runs.has(vm)) {
            mac.runByHand(vm);
          }

          return undefined;
        };

        yield* runtime.start(machine);

        expect({
          run: mac.runs.get(vm)?.job,
          jobExit: mac.exited.get(vm),
          log: yield* read(
            path.join(jobsDir(mac.settings.stateDir), `${vm}.log`)
          ),
          state: (yield* runtime.observe([machine])).get(machine.name),
        }).toStrictEqual({
          run: false,
          jobExit: 2,
          log: `VM "${vm}" is already running!\n`,
          state: "running",
        });
      })
  );

  it.effect(
    "a job that exits for another reason fails the boot with its exit code and log",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);
        const log = path.join(jobsDir(mac.settings.stateDir), `${vm}.log`);

        yield* write(log, "an earlier boot's output\n");
        mac.hooks.kickstart = (label) => {
          mac.exited.set(label, 1);
          writeFileSync(log, "Softnet failed: softnet not found in PATH\n", {
            flag: "a",
          });
        };

        const error = yield* Effect.flip(
          runtime.make(machine, fromImage("base"))
        );

        expect(error._tag).toBe("Internal");
        expect(error.message).toBe(
          "tart run for dev exited 1: Softnet failed: softnet not found in PATH"
        );
      })
  );

  it.effect(
    "a boot whose guest agent never answers leaves its VM running",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        const probed = yield* Latch.make();

        mac.hooks.probe = () => {
          probed.openUnsafe();

          return { exitCode: 1, stderr: "is the Tart Guest Agent running?\n" };
        };

        const creating = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.flip(runtime.make(machine, fromImage("base")))
          );

          yield* probed.await;

          while (fiber.pollUnsafe() === undefined) {
            yield* TestClock.adjust(Duration.seconds(1));
          }

          return yield* Fiber.join(fiber);
        });

        const error = yield* creating.pipe(Effect.provide(TestClock.layer()));

        expect(error).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "not-ready",
        });
        expect(
          calls(mac).filter((line) => line.includes("stop"))
        ).toStrictEqual([]);
        expect(mac.vms.get(vm)).toBe("running");
      })
  );

  it.effect(
    "a diskGiB below the base's disk is Unsizable at tart set, after the clone, and nothing boots",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = { ...machineOn("small"), diskGiB: 20 };
        const vm = vmOf(machine);

        const error = yield* Effect.flip(
          runtime.make(machine, fromImage("base"))
        );

        expect([error._tag, error.message]).toStrictEqual([
          "Unsizable",
          "machine small's disk of 20G is below the disk Tart holds for it, and Tart only grows a disk: New disk size of 22 GB should be larger than the current disk size of 65 GB",
        ]);
        expect(calls(mac)).toStrictEqual([
          `tart clone base ${vm}`,
          `tart get ${vm} --format json`,
          `tart set ${vm} --random-serial --cpu 4 --memory 8192 --disk-size 22`,
        ]);
        expect(mac.vms.get(vm)).toBe("stopped");
      })
  );

  it.effect(
    "start writes the job again, so a job file that's gone or names an older tart is replaced",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [gone, stale] = [machineOn("gone"), machineOn("stale")];

        const file = (machine: Identity) =>
          path.join(jobsDir(mac.settings.stateDir), `${vmOf(machine)}.plist`);

        yield* write(
          file(stale),
          "names /opt/tart/2.40.0/tart.app/Contents/MacOS/tart\n"
        );

        for (const machine of [gone, stale]) {
          mac.vms.set(vmOf(machine), "stopped");
          yield* runtime.start(machine);

          expect(yield* read(file(machine))).toBe(
            plist({
              label: vmOf(machine),
              program: [
                binary,
                "run",
                "--no-graphics",
                "--net-softnet-block=@host",
                vmOf(machine),
              ],
              environment: environment(mac.settings),
              log: path.join(
                jobsDir(mac.settings.stateDir),
                `${vmOf(machine)}.log`
              ),
            })
          );
          expect(mac.vms.get(vmOf(machine))).toBe("running");
        }
      })
  );

  it.effect(
    "start reloads a stopped job launchd holds that runs other arguments, and only kickstarts one that runs this host's",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [current, older] = [machineOn("current"), machineOn("older")];

        const plistOf = (vm: string) =>
          path.join(jobsDir(mac.settings.stateDir), `${vm}.plist`);

        for (const machine of [current, older]) {
          yield* runtime.make(machine, fromImage("base"));
          yield* runtime.stop(machine);
          mac.exited.set(vmOf(machine), 0);
        }

        mac.programs.set(vmOf(older), [
          binary,
          "run",
          "--no-graphics",
          "--net-softnet-block=@host",
          "--suspendable",
          vmOf(older),
        ]);

        const ran = [];

        for (const machine of [current, older]) {
          const before = calls(mac).length;

          yield* runtime.start(machine);
          ran.push(calls(mac).slice(before));
        }

        expect(ran).toStrictEqual([
          [
            `launchctl kickstart gui/501/${vmOf(current)}`,
            `tart exec ${vmOf(current)} true`,
          ],
          [
            `launchctl bootout gui/501/${vmOf(older)}`,
            `launchctl bootstrap gui/501 ${plistOf(vmOf(older))}`,
            `launchctl kickstart gui/501/${vmOf(older)}`,
            `tart exec ${vmOf(older)} true`,
          ],
        ]);
        expect(mac.programs.get(vmOf(older))).toStrictEqual([
          binary,
          "run",
          "--no-graphics",
          "--net-softnet-block=@host",
          vmOf(older),
        ]);
      })
  );

  it.effect(
    "the two-VM count takes every running VM, the operator's too, and machines actions are booting",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [a, b, c] = [machineOn("a"), machineOn("b"), machineOn("c")];

        mac.vms.set("operators-own", "running");
        mac.vms.set(vmOf(a), "running");
        mac.vms.set(vmOf(b), "stopped");

        const refused = yield* Effect.flip(
          admitOn(runtime)({
            action: "startMachine",
            machine: b,
            held: { peers: [a], booting: [b] },
          })
        );

        expect(refused._tag).toBe("Capacity");
        expect(refused.message).toBe(
          `startMachine b would run 3 macOS VMs on this Mac, and Apple allows 2: ${[vmOf(a), vmOf(b), "tart run pid 5001"].toSorted().join(", ")}`
        );

        mac.vms.delete("operators-own");

        const crowded = yield* Effect.flip(
          admitOn(runtime)({
            action: "startMachine",
            machine: b,
            held: { peers: [a], booting: [b, c] },
          })
        );

        expect(crowded._tag).toBe("Capacity");

        yield* admitOn(runtime)({
          action: "startMachine",
          machine: b,
          held: { peers: [a], booting: [b] },
        });
      })
  );

  it.effect(
    "capacity is Apple's two VMs and the VMs admit counts, every running one, the operator's too, and machines being booted, each once; and the cpu and RAM of the host's own",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [a, b, c] = [machineOn("a"), machineOn("b"), machineOn("c")];

        mac.vms.set("operators-own", "running");
        mac.vms.set("operators-stopped", "stopped");
        mac.vms.set(vmOf(a), "running");
        mac.vms.set(vmOf(b), "stopped");

        const operations = yield* operationsOn(runtime);
        expect((yield* operations.capacity([]))[0]).toStrictEqual({
          resource: "runningVms",
          limit: 2,
          used: 2,
        });
        const { handle, ...unresolved } = a;
        const idle = yield* operations.capacity([unresolved, b]);

        const booting = yield* runtime.capacity({
          peers: [b],
          booting: [a, c],
        });

        expect(idle).toStrictEqual([
          { resource: "runningVms", limit: 2, used: 2 },
          { resource: "cpu", used: 4 },
          { resource: "memoryMiB", used: 8192 },
        ]);
        expect(booting).toStrictEqual([
          { resource: "runningVms", limit: 2, used: 3 },
          { resource: "cpu", used: 8 },
          { resource: "memoryMiB", used: 16_384 },
        ]);
      })
  );

  it.effect(
    "the two-VM count takes a running target once: a start of a running machine adds nothing",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const target = machineOn("dev");

        mac.vms.set("operators-own", "running");
        mac.vms.set(vmOf(target), "running");

        yield* admitOn(runtime)({
          action: "startMachine",
          machine: target,
          held: { peers: [], booting: [target] },
        });

        mac.vms.set("operators-other", "running");

        const crowded = yield* Effect.flip(
          admitOn(runtime)({
            action: "startMachine",
            machine: target,
            held: { peers: [], booting: [target] },
          })
        );

        expect(crowded._tag).toBe("Capacity");
      })
  );

  it.effect("a missing builder is refused before a clone", () =>
    Effect.gen(function* () {
      const { mac, runtime } = yield* runtimeOn();
      const source = machineOn("src");
      const copy = snapOf();

      const missing = yield* Effect.flip(runtime.publish(source, copy));

      expect(failure(missing)).toStrictEqual([
        "Missing",
        "machine src is missing from the tart runtime; delete it",
      ]);
      expect(calls(mac)).toStrictEqual([]);
    })
  );

  it("a disk's size in GB, as tart get reads it, gives back the GiB a create or resize asked for", () => {
    const sizes = Array.from({ length: 4096 }, (_, at) => at + 1);

    expect(sizes.filter((gib) => diskGiBOf(diskGb(gib)) !== gib)).toStrictEqual(
      []
    );
  });

  it.effect(
    "a resize sets the vCPUs, memory and disk it is asked, sends no disk Tart already holds, and a size below Tart's least is Unsizable",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        mac.vms.set(vm, "stopped");

        const to = { cpu: 2, memoryMiB: 4096, diskGiB: 60 };

        yield* runtime.resize(machine, to);
        yield* runtime.resize(machine, { ...to, diskGiB: 100 });

        const least = yield* Effect.flip(
          runtime.resize(machine, { cpu: 1, memoryMiB: 8192, diskGiB: 100 })
        );

        expect(calls(mac)).toStrictEqual([
          `tart get ${vm} --format json`,
          `tart set ${vm} --cpu 2 --memory 4096`,
          `tart get ${vm} --format json`,
          `tart set ${vm} --cpu 2 --memory 4096 --disk-size 108`,
          `tart get ${vm} --format json`,
          `tart set ${vm} --cpu 1 --memory 8192`,
        ]);
        expect(failure(least)).toStrictEqual([
          "Unsizable",
          "machine dev's 1 vCPU and 8G are below what its guest takes: Error: VM should have 2 CPU cores at minimum (requested 1)",
        ]);
      })
  );

  it.effect(
    "only a running ASIF disk can use a confirmed capacity when tart get returns null",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const operations = yield* operationsOn(runtime);
        const machine = machineOn("dev");

        const answer = (
          Disk: number | null,
          State = "running",
          DiskFormat = "asif"
        ) => {
          mac.hooks.get = () => ({
            stdout: JSON.stringify({
              CPU: 2,
              Memory: 4096,
              Disk,
              DiskFormat,
              State,
            }),
          });
        };

        const withDisk = operations.sizes(machine, machine.diskGiB);

        answer(diskGb(100));

        expect(yield* withDisk).toStrictEqual({
          cpu: 2,
          memoryMiB: 4096,
          diskGiB: 100,
        });
        answer(null);
        expect(yield* withDisk).toStrictEqual({
          cpu: 2,
          memoryMiB: 4096,
          diskGiB: machine.diskGiB,
        });
        expect((yield* Effect.flip(operations.sizes(machine)))._tag).toBe(
          "Internal"
        );
        answer(null, "stopped");
        expect((yield* Effect.flip(withDisk))._tag).toBe("Internal");
        answer(null, "running", "raw");
        expect((yield* Effect.flip(withDisk))._tag).toBe("Internal");

        mac.hooks.get = () => ({
          exitCode: 1,
          stderr: "Error: VM not found\n",
        });
        expect((yield* Effect.flip(withDisk))._tag).toBe("Internal");
        expect(calls(mac)[0]).toBe(`tart get ${vmOf(machine)} --format json`);
      })
  );

  it.effect(
    "publish clones the stopped builder and create clones the published disk",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();

        const [source, created] = [machineOn("src"), machineOn("created")];

        const copy = snapOf();
        const snap = copyName("mac", copy);

        const disk = (vm: string) => path.join(mac.dirOf(vm), "disk.img");
        mac.vms.set(vmOf(source), "stopped");
        writeFileSync(disk(source.handle), "builder");
        yield* runtime.publish(source, copy);
        writeFileSync(disk(source.handle), "changed");
        yield* runtime.make(created, fromCopy(copy));
        mac.elsewhere.add({
          name: "tart",
          args: `${binary} clone ${vmOf(source)} ${snap}`,
        });
        expect((yield* Effect.flip(runtime.deleteCopy(copy)))._tag).toBe(
          "Internal"
        );
        mac.elsewhere.clear();
        yield* runtime.deleteCopy(copy);
        yield* runtime.deleteCopy(copy);

        expect(readFileSync(disk(created.handle), "utf8")).toBe("builder");
        expect(mac.vms.has(snap)).toBe(false);
      })
  );

  it.effect(
    "find answers the handle a make gave its instance and none for another instance of its name",
    () =>
      Effect.gen(function* () {
        const { runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const later = { ...machine, instance: "76543210".repeat(4) };

        const { handle } = yield* runtime.make(machine, fromImage("base"));

        expect({
          machine: yield* runtime.find(machine),
          later: yield* runtime.find(later),
        }).toStrictEqual({ machine: handle, later: undefined });
      })
  );

  it.effect("create sets sizes that differ from the build copy", () =>
    Effect.gen(function* () {
      const { mac, runtime } = yield* runtimeOn();
      const created = { ...machineOn("created"), cpu: 2, memoryMiB: 4096 };

      const copy = snapOf();

      mac.vms.set(copyName("mac", copy), "stopped");
      yield* runtime.make(created, fromCopy(copy));

      expect(
        calls(mac).filter((line) => line.startsWith("tart set"))
      ).toStrictEqual([
        `tart set ${vmOf(created)} --random-serial --cpu 2 --memory 4096`,
      ]);
    })
  );

  it.effect(
    "stop shuts the guest down from inside and waits for its VM to stop",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));

        const before = calls(mac).length;

        yield* runtime.stop(machine);

        expect(calls(mac).slice(before)).toStrictEqual([
          `tart exec ${vm} sudo -n /sbin/shutdown -h now`,
        ]);
        expect(mac.vms.get(vm)).toBe("stopped");
      })
  );

  it.effect(
    "stop of a stopped VM, or one Tart no longer has, reads its state and does nothing",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [stopped, gone] = [machineOn("down"), machineOn("gone")];

        mac.vms.set(vmOf(stopped), "stopped");

        yield* runtime.stop(stopped);
        yield* runtime.stop(gone);

        expect(calls(mac)).toStrictEqual([]);
      })
  );

  it.effect(
    "a guest that doesn't shut down within a minute is forced off",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        mac.hooks.shutdown = () => ({ exitCode: 0, stdout: "Shutdown NOW!\n" });

        const stopping = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(runtime.stop(machine));

          while (fiber.pollUnsafe() === undefined) {
            yield* TestClock.adjust(Duration.millis(500));
          }

          return yield* Fiber.join(fiber);
        });

        yield* stopping.pipe(Effect.provide(TestClock.layer()));

        expect(
          calls(mac)
            .filter((line) => !line.startsWith("launchctl"))
            .slice(-2)
        ).toStrictEqual([
          `tart exec ${vm} sudo -n /sbin/shutdown -h now`,
          `tart stop --timeout 0 ${vm}`,
        ]);
        expect(mac.vms.get(vm)).toBe("stopped");
      })
  );

  it.effect(
    "a stop cut short once it told the guest to shut down still waits for its VM to stop",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);
        const shutdown = `tart exec ${vm} sudo -n /sbin/shutdown -h now`;

        yield* runtime.make(machine, fromImage("base"));
        mac.hooks.shutdown = () => ({ exitCode: 0, stdout: "Shutdown NOW!\n" });

        const cutShort = Effect.gen(function* () {
          const stopping = yield* Effect.forkChild(runtime.stop(machine));

          while (!calls(mac).includes(shutdown)) {
            yield* Effect.yieldNow;
          }

          const interrupting = yield* Effect.forkChild(
            Fiber.interrupt(stopping)
          );

          yield* TestClock.adjust(Duration.seconds(5));
          yield* Effect.yieldNow;

          const whileHalting = interrupting.pollUnsafe();

          mac.vms.set(vm, "stopped");

          while (interrupting.pollUnsafe() === undefined) {
            yield* TestClock.adjust(Duration.millis(500));
          }

          return whileHalting;
        });

        expect(
          yield* cutShort.pipe(Effect.provide(TestClock.layer()))
        ).toBeUndefined();
        expect(calls(mac)).not.toContain(`tart stop --timeout 0 ${vm}`);
      })
  );

  it.effect(
    "delete forces a running VM off, then removes it, its job, plist and log",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);
        const dir = jobsDir(mac.settings.stateDir);

        yield* runtime.make(machine, fromImage("base"));

        const before = calls(mac).length;

        yield* runtime.delete(machine);

        expect(calls(mac).slice(before)).toStrictEqual([
          `tart delete ${vm}`,
          `tart stop --timeout 0 ${vm}`,
          `tart delete ${vm}`,
          `launchctl bootout gui/501/${vm}`,
        ]);
        expect([mac.vms.has(vm), mac.jobs.has(vm)]).toStrictEqual([
          false,
          false,
        ]);
        expect([
          existsSync(path.join(dir, `${vm}.plist`)),
          existsSync(path.join(dir, `${vm}.log`)),
        ]).toStrictEqual([false, false]);
      })
  );

  it.effect(
    "delete fails, keeping the job, when Tart can't delete the VM",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        yield* runtime.stop(machine);
        mac.hooks.delete = () => ({
          exitCode: 1,
          stderr: "Error: permission denied\n",
        });

        const before = calls(mac).length;
        const error = yield* Effect.flip(runtime.delete(machine));

        expect(error._tag).toBe("Internal");
        expect(error.message).toBe(
          `tart delete ${vm} exited 1: Error: permission denied`
        );
        expect(calls(mac).slice(before)).toStrictEqual([
          `tart delete ${vm}`,
          `tart stop --timeout 0 ${vm}`,
          `tart delete ${vm}`,
        ]);
        expect(mac.jobs.has(vm)).toBe(true);
      })
  );

  it.effect(
    "each tart exec a Tart host runs stays in the host's process group, which launchd ends with the host, and every other command in a group of its own",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");

        yield* runtime.make(machine, fromImage("base"));
        yield* Effect.scoped(
          runtime.exec(machine, { argv: ["/bin/true"], input: Stream.empty })
        );

        yield* runtime.stop(machine);

        const run = (detached: boolean) =>
          mac.spawner.calls
            .filter((call) => call.detached === detached)
            .map((call) =>
              call.file === mac.settings.binary
                ? (call.args[0] ?? "")
                : path.basename(call.file)
            );

        expect({
          own: [...new Set(run(true))].toSorted(),
          hosts: run(false),
        }).toStrictEqual({
          own: ["--version", "clone", "get", "launchctl", "perl", "set"],
          hosts: ["exec", "exec", "exec"],
        });
      })
  );

  it.effect(
    "exec runs the command as root through sudo -n, with its stdin",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");

        const [output, exitCode] = yield* Effect.scoped(
          Effect.flatMap(
            runtime.exec(machine, {
              argv: ["/bin/sh", "-c", "cat >/dev/null"],
              input: Stream.make(new TextEncoder().encode("the input")),
            }),
            (execution) =>
              Effect.all([
                Stream.mkString(Stream.decodeText(execution.output)),
                execution.exitCode,
              ])
          )
        );

        expect([output, exitCode]).toStrictEqual(["ran\n", 0]);
        expect(mac.spawner.calls.at(-1)).toMatchObject({
          file: binary,
          args: [
            "exec",
            "-i",
            vmOf(machine),
            "sudo",
            "-n",
            "--",
            "/bin/sh",
            "-c",
            "cat >/dev/null",
          ],
          stdin: "the input",
        });
      })
  );

  it.effect(
    "observe reads each machine's state from its VM's directory and its job, running no tart",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();

        const [up, down, gone] = [
          machineOn("up"),
          machineOn("down"),
          machineOn("gone"),
        ];

        mac.vms.set(vmOf(up), "running");
        mac.vms.set(vmOf(down), "stopped");

        const operations = yield* operationsOn(runtime);
        const broken = machineOn("broken");
        mac.vms.set(broken.handle, "stopped");
        mac.hooks.print = (vm) =>
          vm === broken.handle ? { exitCode: 1 } : undefined;

        const { handle, ...cloning } = machineOn("cloning");
        mac.elsewhere.add({ name: "tart", args: `tart clone image ${handle}` });

        const before = mac.spawner.calls.length;

        const machines = [up, down, gone, cloning, broken];
        expect(yield* operations.read(machines)).toStrictEqual([
          { name: up.name, state: "running" },
          { name: down.name, state: "stopped" },
          { name: gone.name, state: "missing" },
          { name: cloning.name, state: "unknown" },
          { name: broken.name, state: "unknown" },
        ]);
        expect(yield* operations.capacity(machines)).toStrictEqual([
          { resource: "runningVms", limit: 2, used: 1 },
          { resource: "cpu", unread: [cloning.name, broken.name] },
          { resource: "memoryMiB", unread: [cloning.name, broken.name] },
        ]);
        expect(
          mac.spawner.calls.slice(before).filter(({ file }) => file === binary)
        ).toStrictEqual([]);
      })
  );

  it.effect(
    "a stopped VM whose job launchd has scheduled to spawn, with no run holding its lock, reads stopped, capacity charges nothing, and a start boots it",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        yield* runtime.stop(machine);
        mac.hooks.print = () => ({ stdout: launchctlPrint("spawn-scheduled") });

        const observed = yield* runtime.observe([machine]);
        const used = yield* runtime.capacity({ peers: [machine], booting: [] });
        const before = calls(mac).length;

        yield* runtime.start(machine);

        expect({
          observed,
          used,
          kickstarted: calls(mac)
            .slice(before)
            .filter((line) => line.startsWith("launchctl kickstart")),
          after: yield* runtime.observe([machine]),
        }).toStrictEqual({
          observed: new Map([[machine.name, "stopped"]]),
          used: [
            { resource: "runningVms", limit: 2, used: 0 },
            { resource: "cpu", used: 0 },
            { resource: "memoryMiB", used: 0 },
          ],
          kickstarted: [`launchctl kickstart gui/501/${vm}`],
          after: new Map([[machine.name, "running"]]),
        });
      })
  );

  it.effect(
    "a launchctl print this host can't read makes only its VM read unknown, logging what to do, and fails stop without signaling it",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const other = machineOn("other");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        yield* runtime.make(other, fromImage("base"));
        mac.vms.set(vm, "stopped");
        mac.vms.set(vmOf(other), "stopped");

        const before = calls(mac).length;

        const unreadable = [
          {
            stdout: "gui/501/job = {\n\tstate = running\n}\n",
            why: "no state or arguments this host reads",
          },
          {
            stdout:
              "gui/501/job = {\n\tprogram = /opt/tart\n\targuments = {\n\t\t/opt/tart\n\t}\n}\n",
            why: "no state or arguments this host reads",
          },
          {
            stdout:
              "gui/501/job = {\n\tstate = penned\n\targuments = {\n\t\t/opt/tart\n\t}\n}\n",
            why: 'the state "penned", which this host doesn\'t know',
          },
        ];

        const operations = yield* operationsOn(runtime);
        const logged: string[] = [];
        const seen = [];
        const failures = [];

        for (const { stdout } of unreadable) {
          mac.hooks.print = (label) => (label === vm ? { stdout } : undefined);

          seen.push(
            yield* operations.read([machine, other]).pipe(
              Effect.provide(
                Logger.layer([
                  Logger.make(({ logLevel, message }) => {
                    logged.push(`${logLevel}: ${[message].flat().join(" ")}`);
                  }),
                ])
              )
            )
          );
          failures.push(failure(yield* Effect.flip(runtime.stop(machine))));
        }

        const told = unreadable.map(
          ({ stdout, why }) =>
            `launchctl print gui/501/${vm} printed ${why}, as a macOS other than 27.2, which this release read launchd's jobs on, may: run a clankerbox release qualified on this macOS. It printed: ${stdout.trimEnd()}`
        );

        expect(seen).toStrictEqual(
          unreadable.map(() => [
            { name: machine.name, state: "unknown" },
            { name: other.name, state: "stopped" },
          ])
        );
        expect(logged).toStrictEqual(
          told.map((message) => `Warn: read ${machine.name}: ${message}`)
        );
        expect(failures).toStrictEqual(
          told.map((message) => ["Internal", message])
        );
        expect(calls(mac).slice(before)).toStrictEqual([]);
      })
  );

  it.effect(
    "a read answers while a create's tart set grows the new VM's disk",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [growing, other] = [machineOn("growing"), machineOn("other")];
        const release = yield* Deferred.make<undefined>();
        const setting = yield* Deferred.make<undefined>();

        mac.vms.set(vmOf(other), "running");
        mac.hooks.set = () => {
          Deferred.doneUnsafe(setting, Exit.succeed(undefined));

          return { until: Deferred.await(release) };
        };

        const creating = yield* Effect.forkChild(
          runtime.make(growing, fromImage("base"))
        );

        yield* Deferred.await(setting);

        const reads = yield* Effect.all([
          runtime.observe([growing, other]),
          runtime.find(growing),
        ]).pipe(Effect.timeoutOption(Duration.seconds(2)));

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(creating);

        expect(reads._tag === "Some" ? reads.value : "hung").toStrictEqual([
          new Map([
            ["growing", "stopped"],
            ["other", "running"],
          ]),
          vmOf(growing),
        ]);
      })
  );

  it.effect(
    "Apple's two-VM count takes every tart run on the Mac, in any Tart home, and nothing else",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [a, b] = [machineOn("a"), machineOn("b")];

        mac.vms.set(vmOf(a), "running");
        mac.vms.set(vmOf(b), "stopped");
        mac.elsewhere.add({
          name: "tart",
          args: "/Applications/Tart App/tart.app/Contents/MacOS/tart run --no-graphics operators-vm",
        });

        const held = { peers: [a, b], booting: [] };

        const used = yield* runtime.capacity(held);

        const refused = yield* admitOn(runtime)({
          action: "startMachine",
          machine: b,
          held: { peers: [a], booting: [b] },
        }).pipe(
          Effect.match({ onFailure: failure, onSuccess: () => "admitted" })
        );

        mac.elsewhere.clear();

        yield* admitOn(runtime)({
          action: "startMachine",
          machine: b,
          held: { peers: [a], booting: [b] },
        });

        expect(used[0]).toStrictEqual({
          resource: "runningVms",
          limit: 2,
          used: 2,
        });
        expect(refused).toStrictEqual([
          "Capacity",
          `startMachine b would run 3 macOS VMs on this Mac, and Apple allows 2: ${[vmOf(a), vmOf(b), "tart run pid 6000"].toSorted().join(", ")}`,
        ]);
      })
  );

  it.effect(
    "a VM a tart run outside its job runs reads running, however that run's executable is named: a start boots nothing, capacity counts it, and a stop shuts it down and waits for that run to end",
    () =>
      Effect.gen(function* () {
        for (const executable of [
          "tart",
          "/usr/local/bin/tart-2.42.0",
          "/opt/tart builds/tart",
        ]) {
          const { mac, runtime } = yield* runtimeOn();
          const machine = machineOn("dev");
          const vm = vmOf(machine);

          yield* runtime.make(machine, fromImage("base"));
          yield* runtime.stop(machine);
          mac.runByHand(vm, [executable, "run", "--no-graphics", vm]);

          const before = calls(mac).length;
          const observed = yield* runtime.observe([machine]);

          yield* runtime.start(machine);

          const used = yield* runtime.capacity({
            peers: [machine],
            booting: [],
          });

          yield* runtime.stop(machine);

          expect([executable, observed]).toStrictEqual([
            executable,
            new Map([[machine.name, "running"]]),
          ]);
          expect(used[0]).toStrictEqual({
            resource: "runningVms",
            limit: 2,
            used: 1,
          });
          expect(calls(mac).slice(before)).toStrictEqual([
            `tart exec ${vm} sudo -n /sbin/shutdown -h now`,
          ]);
          expect(yield* runtime.observe([machine])).toStrictEqual(
            new Map([[machine.name, "stopped"]])
          );
        }
      })
  );

  it.effect(
    "a named lock error spares healthy peers but fails counting and mutations; a broken lock reader also fails observation",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const config = path.join(mac.dirOf(machine.handle), "config.json");

        yield* runtime.make(machine, fromImage("base"));

        const before = calls(mac).length;

        const other = machineOn("other");
        mac.vms.set(other.handle, "stopped");
        const operations = yield* operationsOn(runtime);
        const denied = `error Permission denied\t${config}\n`;
        mac.hooks.locks = () => ({
          stdout: `${denied}0\t${path.join(mac.dirOf(other.handle), "config.json")}\nend\n`,
        });

        expect(yield* operations.read([machine, other])).toStrictEqual([
          { name: machine.name, state: "unknown" },
          { name: other.name, state: "stopped" },
        ]);
        expect(
          (yield* Effect.flip(operations.capacity([machine, other])))._tag
        ).toBe("Internal");
        expect(
          (yield* Effect.flip(
            admitOn(runtime)({
              action: "startMachine",
              machine: other,
              held: { peers: [machine], booting: [other] },
            })
          ))._tag
        ).toBe("Internal");

        const answers = [
          {
            reply: { exitCode: 255, stderr: "perl: not found\n" },
            message:
              "/usr/bin/perl reading the VMs' locks exited 255: perl: not found",
          },
          {
            reply: { stdout: `5001\t${config}\n` },
            message:
              "/usr/bin/perl reading the VMs' locks: it answered 1 lines for 1 paths, with no end",
          },
          {
            reply: { stdout: `${denied}end\n` },
            message: `/usr/bin/perl reading the VMs' locks: ${config}: error Permission denied`,
            named: true,
          },
        ];

        for (const { reply, message, named } of answers) {
          mac.hooks.locks = () => reply;

          if (named !== true) {
            expect(
              failure(yield* Effect.flip(operations.read([machine])))
            ).toStrictEqual(["Internal", message]);
          }

          expect(
            [
              yield* Effect.flip(runtime.guestState(machine)),
              yield* Effect.flip(runtime.start(machine)),
              yield* Effect.flip(runtime.stop(machine)),
              yield* Effect.flip(runtime.publish(machine, snapOf())),
            ].map(failure)
          ).toStrictEqual(
            Array.from({ length: 4 }, () => ["Internal", message])
          );
        }

        expect(calls(mac).slice(before)).toStrictEqual([]);
      })
  );

  it.effect(
    "a ps that fails fails capacity and a boot's admission as Internal",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");

        mac.hooks.ps = () => ({ exitCode: 1, stderr: "ps: fault\n" });

        expect(
          [
            yield* Effect.flip(
              runtime.capacity({ peers: [machine], booting: [] })
            ),
            yield* Effect.flip(
              runtime.admission?.admit({
                action: "createMachine",
                machine,
                held: { peers: [], booting: [machine] },
              }) ?? Effect.void
            ),
          ].map(failure)
        ).toStrictEqual(
          Array.from({ length: 2 }, () => [
            "Internal",
            "ps exited 1: ps: fault",
          ])
        );
      })
  );

  it.effect(
    "a VM whose directory is gone reads missing, though its job still runs",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        rmSync(path.join(mac.settings.tartHome ?? "", "vms", vm), {
          recursive: true,
        });

        expect(yield* runtime.observe([machine])).toStrictEqual(
          new Map([[machine.name, "missing"]])
        );
      })
  );

  it.effect(
    "capacity counts a tart run of another home's VM whose name holds this host's VM's apart from it",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        mac.elsewhere.add({
          name: "tart",
          args: `/opt/other/tart run --no-graphics ${vm}-copy`,
        });

        const [runs] = yield* runtime.capacity({
          peers: [machine],
          booting: [],
        });

        expect(runs).toStrictEqual({
          resource: "runningVms",
          limit: 2,
          used: 2,
        });
      })
  );

  it.effect(
    "a VM whose job launchd is starting reads running before its tart run begins",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");

        yield* runtime.make(machine, fromImage("base"));
        yield* runtime.stop(machine);
        mac.starting.add(vmOf(machine));

        expect(yield* runtime.observe([machine])).toStrictEqual(
          new Map([[machine.name, "running"]])
        );
        expect(
          yield* runtime.capacity({ peers: [machine], booting: [] })
        ).toStrictEqual([
          { resource: "runningVms", limit: 2, used: 0 },
          { resource: "cpu", used: machine.cpu },
          { resource: "memoryMiB", used: machine.memoryMiB },
        ]);
      })
  );

  it.effect(
    "delete of a VM a tart run outside its job runs forces that run off, then removes the VM",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        yield* runtime.make(machine, fromImage("base"));
        yield* runtime.stop(machine);
        mac.runByHand(vm);

        const before = calls(mac).length;

        yield* runtime.delete(machine);

        expect(calls(mac).slice(before)).toStrictEqual([
          `tart delete ${vm}`,
          `tart stop --timeout 0 ${vm}`,
          `tart delete ${vm}`,
          `launchctl bootout gui/501/${vm}`,
        ]);
        expect([mac.vms.has(vm), mac.runs.has(vm)]).toStrictEqual([
          false,
          false,
        ]);
      })
  );

  it.effect(
    "a forced stop waits for the tart run to end after tart stop returns, and fails, deleting nothing, when it never ends",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const [lingering, stuck] = [machineOn("lingering"), machineOn("stuck")];

        yield* runtime.make(lingering, fromImage("base"));
        yield* runtime.make(stuck, fromImage("base"));

        const deleting = (machine: Sized, ends: boolean) =>
          Effect.gen(function* () {
            const before = calls(mac).length;
            const stopping = yield* Latch.make();
            mac.hooks.stop = () => {
              stopping.openUnsafe();

              return { exitCode: 0 };
            };

            const fiber = yield* Effect.forkChild(
              Effect.exit(runtime.delete(machine))
            );

            yield* stopping.await;
            yield* TestClock.adjust(Duration.seconds(5));

            const waited = fiber.pollUnsafe() === undefined;

            if (ends) {
              mac.vms.set(vmOf(machine), "stopped");
            }

            while (fiber.pollUnsafe() === undefined) {
              yield* TestClock.adjust(Duration.millis(500));
            }

            const exit = yield* Fiber.join(fiber);

            return {
              waited,
              failed: Exit.isFailure(exit)
                ? exit.cause
                    .toString()
                    .includes(
                      `${vmOf(machine)} still runs 10s after tart stop --timeout 0`
                    )
                : false,
              calls: calls(mac).slice(before),
              held: mac.vms.has(vmOf(machine)),
            };
          });

        const ended = yield* deleting(lingering, true).pipe(
          Effect.provide(TestClock.layer())
        );

        const never = yield* deleting(stuck, false).pipe(
          Effect.provide(TestClock.layer())
        );

        expect([ended, never]).toStrictEqual([
          {
            waited: true,
            failed: false,
            calls: [
              `tart delete ${vmOf(lingering)}`,
              `tart stop --timeout 0 ${vmOf(lingering)}`,
              `tart delete ${vmOf(lingering)}`,
              `launchctl bootout gui/501/${vmOf(lingering)}`,
            ],
            held: false,
          },
          {
            waited: true,
            failed: true,
            calls: [
              `tart delete ${vmOf(stuck)}`,
              `tart stop --timeout 0 ${vmOf(stuck)}`,
            ],
            held: true,
          },
        ]);
      })
  );

  it.effect(
    "capacity and admission count the host's own VMs by the binary it runs, whatever its file is named",
    () =>
      Effect.gen(function* () {
        const { runtime } = yield* runtimeOn({
          binary: "/opt/tart/2.42.0/bin/tart-2.42.0",
        });

        const [a, b, c] = [machineOn("a"), machineOn("b"), machineOn("c")];

        yield* runtime.make(a, fromImage("base"));
        yield* runtime.make(b, fromImage("base"));

        const held = { peers: [a, b], booting: [] };

        const used = yield* runtime.capacity(held);

        const refused = yield* Effect.flip(
          admitOn(runtime)({
            action: "createMachine",
            machine: c,
            held: { ...held, booting: [c] },
          })
        );

        expect(used[0]).toStrictEqual({
          resource: "runningVms",
          limit: 2,
          used: 2,
        });
        expect(failure(refused)).toStrictEqual([
          "Capacity",
          `createMachine c would run 3 macOS VMs on this Mac, and Apple allows 2: ${[vmOf(a), vmOf(b), vmOf(c)].toSorted().join(", ")}`,
        ]);
      })
  );
});

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "find answers a machine's handle while the Tart home holds its VM or its job's plist or log is left, and nothing once all are gone",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        const plistFile = path.join(
          jobsDir(mac.settings.stateDir),
          `${vm}.plist`
        );

        const found = runtime.find(machine);

        yield* runtime.make(machine, fromImage("base"));

        const listed = yield* found;

        mac.vms.delete(vm);

        const jobLeft = yield* found;

        rmSync(plistFile);

        const logLeft = yield* found;

        yield* runtime.delete(machine);
        yield* runtime.delete(machine);

        expect([listed, jobLeft, logLeft]).toStrictEqual([vm, vm, vm]);
        expect(yield* found).toBeUndefined();
        expect([mac.jobs.has(vm), existsSync(mac.logOf(vm))]).toStrictEqual([
          false,
          false,
        ]);
      })
  );

  it.effect(
    "removal needs an absent Tart directory and no surviving run, even without a handle",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const ended = finishOn(yield* operationsOn(runtime));
        const machine = machineOn("dev");
        const { name, instance } = machine;
        const undo = { _tag: "remove", machine: { name, instance } } as const;
        const copy = snapOf();
        const discard = { _tag: "deleteCopy", copy } as const;

        for (const vm of [machine.handle, copy.handle]) {
          mac.vms.set(vm, "stopped");
          rmSync(
            path.join(
              mac.dirOf(vm),
              vm === copy.handle ? "nvram.bin" : "config.json"
            )
          );
          writeFileSync(path.join(mac.dirOf(vm), "disk.img"), "private");
        }

        const disk = (vm: string) =>
          readFileSync(path.join(mac.dirOf(vm), "disk.img"), "utf8");

        expect((yield* ended("undo", 1, undo)).status).toBe("failed");
        expect(
          (yield* ended("delete", 2, { _tag: "remove", machine })).status
        ).toBe("failed");
        expect((yield* ended("discard", 1, discard)).status).toBe("failed");
        expect(disk(machine.handle)).toBe("private");
        expect(disk(copy.handle)).toBe("private");

        symlinkSync(
          "disk.img",
          path.join(mac.dirOf(machine.handle), "config.json")
        );
        expect((yield* ended("redirected", 3, undo)).status).toBe("failed");
        expect(disk(machine.handle)).toBe("private");
        mac.vms.delete(machine.handle);
        mac.elsewhere.add({ name: "tart", args: `tart run ${machine.handle}` });
        expect((yield* ended("busy", 4, undo)).status).toBe("failed");
        mac.elsewhere.clear();
        expect((yield* ended("gone", 5, undo)).status).toBe("done");

        mac.vms.set(copy.handle, "stopped");
        mac.hooks.delete = () => ({ exitCode: 0 });
        expect((yield* ended("unconfirmed", 2, discard)).status).toBe("failed");
        delete mac.hooks.delete;
        expect((yield* ended("repaired", 3, discard)).status).toBe("done");
        expect(existsSync(mac.dirOf(copy.handle))).toBe(false);
      })
  );

  it.effect(
    "a failed admission clones nothing; undo confirms no pending clone when ps recovers",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const operations = yield* operationsOn(runtime);
        const machine = machineOn("dev");
        const identity = { name: machine.name, instance: machine.instance };

        mac.hooks.ps = () => ({ exitCode: 1, stderr: "ps: fault\n" });

        const ended = finishOn(operations);

        const made = yield* ended("make", 1, {
          _tag: "make",
          machine: { ...identity, cpu: 4, memoryMiB: 8192, diskGiB: 60 },
          builder: {},
          source: {
            _tag: "base",
            base: "macos",
            binding: createHash("sha256").update("base").digest("hex"),
          },
          machines: [],
        });

        delete mac.hooks.ps;

        const undone = yield* ended("undo", 2, {
          _tag: "remove",
          machine: identity,
        });

        expect([
          made.status,
          made.outcome.handle,
          made.error === undefined ? undefined : failure(made.error),
        ]).toStrictEqual([
          "failed",
          undefined,
          ["Internal", "The host could not prepare the builder"],
        ]);
        expect(undone.status).toBe("done");
        expect(calls(mac)).toStrictEqual([]);
      })
  );

  it.effect(
    "the undo of a make that failed in Tart, sent again with no handle after its host died past tart delete, removes the VM's job, plist and log",
    () =>
      Effect.gen(function* () {
        const { mac, runtime } = yield* runtimeOn();
        const operations = yield* operationsOn(runtime);
        const machine = machineOn("dev");
        const vm = vmOf(machine);

        const plistFile = path.join(
          jobsDir(mac.settings.stateDir),
          `${vm}.plist`
        );

        const identity = { name: machine.name, instance: machine.instance };

        mac.hooks.kickstart = (label) => {
          mac.exited.set(label, 1);
        };

        const ended = finishOn(operations);

        const made = yield* ended("make", 1, {
          _tag: "make",
          machine: { ...identity, cpu: 4, memoryMiB: 8192, diskGiB: 60 },
          builder: {},
          source: {
            _tag: "base",
            base: "macos",
            binding: createHash("sha256").update("base").digest("hex"),
          },
          machines: [],
        });

        const left = [mac.jobs.has(vm), existsSync(plistFile)];

        mac.vms.delete(vm);

        const undone = yield* ended("undo", 2, {
          _tag: "remove",
          machine: identity,
        });

        expect([made.status, made.outcome.handle, left]).toStrictEqual([
          "failed",
          undefined,
          [true, true],
        ]);
        expect(undone.status).toBe("done");
        expect([
          mac.jobs.has(vm),
          existsSync(plistFile),
          existsSync(mac.logOf(vm)),
        ]).toStrictEqual([false, false, false]);
      })
  );
});
