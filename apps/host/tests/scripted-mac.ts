import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";

import { reader, readerArguments } from "../src/platform/tart/locks.ts";
import { jobsDir } from "../src/platform/tart/tart.ts";
import type { Settings } from "../src/platform/tart/tart.ts";
import { scripted } from "./scripted.ts";
import type { Call, Reply } from "./scripted.ts";

export const binary = "/opt/tart/2.42.0/tart.app/Contents/MacOS/tart";

export const launchctl = "/bin/launchctl";

export const ps = "/bin/ps";

type VmState = "running" | "stopped";

interface Run {
  readonly pid: number;
  readonly argv: readonly string[];
  readonly job: boolean;
}

const unpack = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      config: Schema.Record(Schema.String, Schema.Json),
      disk: Schema.String,
      nvram: Schema.String,
      capacity: Schema.Int,
    })
  )
);

interface Hooks {
  macOS?: Reply;
  hardware?: Reply;
  imported?: (vm: string) => void;

  kickstart?: (vm: string) => void;
  stop?: (vm: string) => Reply | undefined;
  probe?: (vm: string) => Reply;
  shutdown?: (vm: string) => Reply;
  set?: (vm: string) => Reply | undefined;
  clone?: (from: string, to: string) => Reply | undefined;
  delete?: (vm: string) => Reply | undefined;
  print?: (vm: string) => Reply | undefined;
  get?: (vm: string) => Reply;
  locks?: () => Reply | undefined;
  ps?: () => Reply | undefined;
}

const programIn = (plistText: string) =>
  [
    ...(
      /<key>ProgramArguments<\/key>\s*<array>(?<program>[\s\S]*?)<\/array>/u.exec(
        plistText
      )?.groups?.["program"] ?? ""
    ).matchAll(/<string>(?<text>.*?)<\/string>/gu),
  ].map(({ groups }) =>
    (groups?.["text"] ?? "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&")
  );

const printed = (name: string) =>
  readFileSync(
    fileURLToPath(
      new URL(`platform/tart/launchctl/${name}.txt`, import.meta.url)
    ),
    "utf-8"
  );

const prints = { running: printed("running"), exited: printed("exited") };

const shown = (
  target: string,
  program: readonly string[],
  run: Run | undefined,
  lastExit: number | undefined
) =>
  (run === undefined ? prints.exited : prints.running)
    .replaceAll("gui/501/rcv-f5x", target)
    .replace(/^\tprogram = .*$/mu, () => `\tprogram = ${program[0] ?? ""}`)
    .replace(
      /^\targuments = \{\n(?:\t\t.*\n)*\t\}$/mu,
      () =>
        `\targuments = {\n${program.map((arg) => `\t\t${arg}\n`).join("")}\t}`
    )
    .replace(/^\tpid = \d+$/mu, () => `\tpid = ${run?.pid ?? 0}`)
    .replace(
      /^\tlast exit code = .*$/mu,
      () => `\tlast exit code = ${lastExit ?? "(never exited)"}`
    );

const flagged = (rest: readonly string[], flag: string, had: number) => {
  const at = rest.indexOf(flag);

  return at === -1 ? had : Number(rest[at + 1]);
};

export const scriptedMac = (stateDir: string, tart = binary) => {
  const runs = new Map<string, Run>();
  const elsewhere = new Set<{ readonly name: string; readonly args: string }>();
  const jobs = new Set<string>();
  const starting = new Set<string>();
  const programs = new Map<string, readonly string[]>();
  const exited = new Map<string, number>();

  const hooks: Hooks = {};
  const tartHome = path.join(path.dirname(stateDir), "tart");
  const dirOf = (vm: string) => path.join(tartHome, "vms", vm);

  const logOf = (vm: string) => path.join(jobsDir(stateDir), `${vm}.log`);

  const files = ["config.json", "nvram.bin", "disk.img"];

  const held = (vm: string) =>
    files.every((file) => existsSync(path.join(dirOf(vm), file)));

  let pids = 5000;

  const run = (vm: string, argv: readonly string[], job: boolean) => {
    pids += 1;
    runs.set(vm, { pid: pids, argv, job });
  };

  const ended = (vm: string) => {
    if (runs.get(vm)?.job === true) {
      exited.set(vm, 0);
    }

    runs.delete(vm);
  };

  const jobProgram = (vm: string) => [
    tart,
    "run",
    "--no-graphics",
    "--net-softnet-block=@host",
    vm,
  ];

  const vms = {
    get: (vm: string): VmState | undefined => {
      if (!held(vm)) {
        return undefined;
      }

      if (runs.has(vm)) {
        return "running";
      }

      return "stopped";
    },
    has: held,
    keys: () =>
      existsSync(path.join(tartHome, "vms"))
        ? readdirSync(path.join(tartHome, "vms")).filter(held)
        : [],
    set: (vm: string, state: VmState) => {
      mkdirSync(dirOf(vm), { recursive: true });

      for (const file of files) {
        if (!existsSync(path.join(dirOf(vm), file))) {
          writeFileSync(path.join(dirOf(vm), file), "");
        }
      }

      if (state === "running") {
        jobs.add(vm);

        if (!programs.has(vm)) {
          programs.set(vm, jobProgram(vm));
        }

        run(vm, programs.get(vm) ?? [], true);
      } else {
        runs.delete(vm);
      }
    },
    delete: (vm: string) => {
      runs.delete(vm);
      rmSync(dirOf(vm), { recursive: true, force: true });
    },
  };

  const runByHand = (
    vm: string,
    argv: readonly string[] = ["tart", "run", vm]
  ) => {
    vms.set(vm, "stopped");
    run(vm, argv, false);
  };

  const startVm = (vm: string) => {
    mkdirSync(dirOf(vm), { recursive: true });
    writeFileSync(path.join(dirOf(vm), "control.sock"), "");
    run(vm, programs.get(vm) ?? jobProgram(vm), true);
  };

  const sizes = new Map<
    string,
    { readonly CPU: number; readonly Memory: number }
  >();

  /**
   * Each VM's ASIF disk in bytes, as diskutil reads them: past the GB `tart get` floors them to,
   * so a `--disk-size` of that GB is below them, which Tart refuses as a shrink.
   * https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L36
   */
  const diskBytes = new Map<string, number>();
  const baseDiskBytes = 65e9 + 4096;

  const tartCommand = ({ args, stdin }: Call): Reply | undefined => {
    const [command = "", ...rest] = args;
    const vm = rest[0] ?? "";

    switch (command) {
      case "--version": {
        return { stdout: "2.42.0\n" };
      }

      case "export": {
        const read = (name: string) =>
          readFileSync(path.join(dirOf(vm), name), "utf8");

        writeFileSync(
          rest[1] ?? "",
          JSON.stringify({
            config: Schema.decodeSync(Schema.fromJsonString(Schema.Json))(
              read("config.json")
            ),
            disk: read("disk.img"),
            nvram: read("nvram.bin"),
            capacity: diskBytes.get(vm) ?? baseDiskBytes,
          })
        );

        return undefined;
      }

      case "import": {
        const target = rest[1] ?? "";
        const dir = dirOf(target);

        if (existsSync(dir)) {
          return { exitCode: 1, stderr: "VM already exists" };
        }

        const { config, disk, nvram, capacity } = unpack(
          readFileSync(vm, "utf8")
        );

        vms.set(target, "stopped");
        diskBytes.set(target, capacity);
        writeFileSync(
          path.join(dir, "config.json"),
          JSON.stringify(
            {
              ...Object.fromEntries(Object.entries(config).toReversed()),
              macAddress: "12:34:56:78:9a:bc",
            },
            null,
            2
          )
        );
        writeFileSync(path.join(dir, "disk.img"), disk);
        writeFileSync(path.join(dir, "nvram.bin"), nvram);
        hooks.imported?.(target);

        return undefined;
      }

      case "list": {
        throw new Error("the Tart host runs no tart list");
      }

      // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Clone.swift#L180
      case "clone": {
        const target = rest[1] ?? "";
        const hooked = hooks.clone?.(vm, target);

        if (hooked !== undefined) {
          return hooked;
        }

        if (!held(vm)) {
          return { exitCode: 2, stderr: `VM "${vm}" does not exist` };
        }

        if (existsSync(dirOf(target))) {
          return {
            exitCode: 1,
            stderr: `Error: VM "${target}" already exists, use --overwrite to replace it\n`,
          };
        }

        mkdirSync(dirOf(target));

        for (const file of files) {
          copyFileSync(
            path.join(dirOf(vm), file),
            path.join(dirOf(target), file)
          );
        }

        diskBytes.set(target, diskBytes.get(vm) ?? baseDiskBytes);
        sizes.set(target, sizes.get(vm) ?? { CPU: 4, Memory: 8192 });

        return undefined;
      }

      case "set": {
        const hooked = hooks.set?.(vm);

        if (hooked !== undefined) {
          return hooked;
        }

        const at = rest.indexOf("--disk-size");
        const holds = diskBytes.get(vm) ?? baseDiskBytes;
        const size = at === -1 ? holds / 1e9 : Number(rest[at + 1]);
        const cpu = Number(rest[rest.indexOf("--cpu") + 1]);

        if (cpu === 1) {
          return {
            exitCode: 1,
            stderr:
              "Error: VM should have 2 CPU cores at minimum (requested 1)\n",
          };
        }

        // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L318-L335
        if (size * 1e9 < holds) {
          return {
            exitCode: 1,
            stderr: `New disk size of ${size} GB should be larger than the current disk size of ${Math.floor(holds / 1e9)} GB\n`,
          };
        }

        if (size * 1e9 > holds) {
          diskBytes.set(vm, size * 1e9);
        }

        const had = sizes.get(vm) ?? { CPU: 4, Memory: 8192 };

        sizes.set(vm, {
          CPU: flagged(rest, "--cpu", had.CPU),
          Memory: flagged(rest, "--memory", had.Memory),
        });

        return undefined;
      }

      case "get": {
        return (
          hooks.get?.(vm) ?? {
            stdout: JSON.stringify({
              ...(sizes.get(vm) ?? { CPU: 4, Memory: 8192 }),
              DiskFormat: "asif",
              State: vms.get(vm),
              Disk: Math.floor((diskBytes.get(vm) ?? baseDiskBytes) / 1e9),
            }),
          }
        );
      }

      case "exec": {
        if (vm === "-i") {
          return {
            exitCode: 0,
            stdout: args.at(-1) === "cat" ? (stdin ?? "") : "ran\n",
          };
        }

        if (!runs.has(vm)) {
          return { exitCode: 2, stderr: `Error: VM "${vm}" is not running\n` };
        }

        if (rest.includes("/sbin/shutdown")) {
          if (hooks.shutdown !== undefined) {
            return hooks.shutdown(vm);
          }

          ended(vm);

          return undefined;
        }

        return hooks.probe?.(vm);
      }

      case "stop": {
        const target = rest.at(-1) ?? "";
        const hooked = hooks.stop?.(target);

        if (hooked !== undefined) {
          return hooked;
        }

        if (!runs.has(target)) {
          return { exitCode: 2 };
        }

        ended(target);

        return undefined;
      }

      case "delete": {
        if (hooks.delete !== undefined) {
          return hooks.delete(vm);
        }

        if (!existsSync(path.join(dirOf(vm), "config.json"))) {
          return {
            exitCode: 2,
            stderr: `the specified VM "${vm}" does not exist\n`,
          };
        }

        if (runs.has(vm)) {
          return { exitCode: 1, stderr: `VM "${vm}" is running\n` };
        }

        vms.delete(vm);

        return undefined;
      }

      default: {
        return undefined;
      }
    }
  };

  const launchd = (args: readonly string[]): Reply | undefined => {
    const [command = "", target = ""] = args;
    const label = target.split("/").at(-1) ?? "";

    switch (command) {
      case "print": {
        const answer = hooks.print?.(label);

        if (answer !== undefined) {
          return answer;
        }

        if (!jobs.has(label)) {
          return {
            exitCode: 113,
            stderr: printed("not-loaded").replaceAll(
              "rcv-f5x-never-loaded",
              label
            ),
          };
        }

        const running = runs.get(label);

        if (starting.has(label)) {
          return {
            stdout: shown(
              target,
              programs.get(label) ?? [],
              { pid: 0, argv: [], job: true },
              exited.get(label)
            ).replace("\tstate = running\n", "\tstate = xpcproxy\n"),
          };
        }

        return {
          stdout: shown(
            target,
            programs.get(label) ?? [],
            running?.job === true ? running : undefined,
            exited.get(label)
          ),
        };
      }

      case "bootstrap": {
        const file = args[2] ?? "";

        jobs.add(path.basename(file, ".plist"));
        programs.set(
          path.basename(file, ".plist"),
          programIn(readFileSync(file, "utf-8"))
        );

        return undefined;
      }

      case "kickstart": {
        if (!jobs.has(label)) {
          return {
            exitCode: 113,
            stderr: `Could not find service "${label}" in domain for user gui: 501\n`,
          };
        }

        if (runs.get(label)?.job === true) {
          return undefined;
        }

        if (runs.has(label)) {
          exited.set(label, 2);
          appendFileSync(logOf(label), `VM "${label}" is already running!\n`);
        } else if (hooks.kickstart === undefined) {
          startVm(label);
        } else {
          hooks.kickstart(label);
        }

        return undefined;
      }

      case "bootout": {
        programs.delete(label);

        if (runs.get(label)?.job === true) {
          runs.delete(label);
        }

        return jobs.delete(label)
          ? undefined
          : { exitCode: 3, stderr: "Boot-out failed: 3\n" };
      }

      default: {
        return undefined;
      }
    }
  };

  const processes = () =>
    [
      { pid: 1, name: "launchd", args: "/sbin/launchd" },
      { pid: 311, name: "zsh", args: "-zsh" },
      { pid: 312, name: "sh", args: `sh -c ${tart} run not-a-vm` },
      {
        pid: 313,
        name: path.basename(tart),
        args: `${tart} exec -i vm sudo -n -- /usr/local/bin/tart run not-a-vm`,
      },
      ...[...runs.values()].map(({ pid, argv }) => ({
        pid,
        name: path.basename(argv[0] ?? ""),
        args: argv.join(" "),
      })),
      ...[...elsewhere].map((other, at) => ({ pid: 6000 + at, ...other })),
    ]
      .map(
        ({ pid, name, args }) =>
          `${String(pid).padStart(5)} ${name.slice(0, 16).padEnd(16)} ${args}`
      )
      .join("\n");

  const spawner = scripted((call: Call): Reply | undefined => {
    switch (call.file) {
      case "/usr/bin/uname": {
        return { stdout: "arm64\n" };
      }

      case "/usr/bin/sw_vers": {
        return hooks.macOS ?? { stdout: "26.2\n" };
      }

      case "/usr/bin/osascript": {
        return (
          hooks.hardware ?? {
            stdout:
              call.args.at(-1) === "bW9kZWw=" ? "supported\n" : "unsupported\n",
          }
        );
      }

      case tart: {
        return tartCommand(call);
      }

      case launchctl: {
        return launchd(call.args);
      }

      case ps: {
        if (call.args.join(" ") !== "-axww -o pid=,ucomm=,args=") {
          return {
            exitCode: 1,
            stderr: `ps: the scripted Mac lists only pid=,ucomm=,args=\n`,
          };
        }

        return hooks.ps?.() ?? { stdout: processes() };
      }

      case reader: {
        const paths = call.args.slice(3);

        if (call.args.join("\n") !== readerArguments(paths).join("\n")) {
          return {
            exitCode: 2,
            stderr: "the scripted Mac's Perl runs only the lock reader\n",
          };
        }

        return (
          hooks.locks?.() ?? {
            stdout: [
              ...paths.map((file) =>
                existsSync(file)
                  ? `${runs.get(path.basename(path.dirname(file)))?.pid ?? 0}\t${file}`
                  : `none\t${file}`
              ),
              "end",
              "",
            ].join("\n"),
          }
        );
      }

      default: {
        return undefined;
      }
    }
  });

  const settings: Settings = {
    binary: tart,
    hostId: "mac",
    stateDir,
    uid: 501,
    tartHome,
  };

  return {
    vms,
    runs,
    elsewhere,
    jobs,
    starting,
    programs,
    exited,
    hooks,
    spawner,
    settings,
    logOf,
    dirOf,
    startVm,
    runByHand,
  };
};

export type ScriptedMac = ReturnType<typeof scriptedMac>;
