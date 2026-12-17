import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  mkdir,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, FileSystem, Schema } from "effect";

import type { Probes, Settings } from "../src/platform/smolvm/smolvm.ts";
import { minimumVersion, templates } from "../src/platform/smolvm/smolvm.ts";
import { scripted } from "./scripted.ts";
import type { Call, Reply } from "./scripted.ts";

export interface Vm {
  state: string;
  forwards: readonly string[];
  sizes?: Readonly<Record<SizeFlag, number | undefined>> | undefined;
  readonly unpacked?: string | undefined;
}

type SizeFlag = "--cpus" | "--mem" | "--storage";

export interface Faults {
  reply?: ((call: Call) => Reply | undefined) | undefined;
}

const scopeOf = /^smolvm-vm-(?<name>.+)\.scope$/u;

const live = new Set(["running", "frozen"]);

const valuesOf = (args: readonly string[], flag: string) =>
  args.flatMap((arg, at) =>
    arg === flag && args[at + 1] !== undefined ? [args[at + 1] ?? ""] : []
  );

const decodePack = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ vm: Schema.String, workspace: Schema.Boolean })
  )
);

const environment = Schema.decodeUnknownSync(
  Schema.Struct({ SMOLVM_DATA_DIR: Schema.String })
);

export const dataDir = ({ env }: Call): Reply => ({
  stdout: `${environment(env).SMOLVM_DATA_DIR}\n`,
});

const hostPort = (forward: string) => Number(forward.split(":")[0]);

const inUse = (forward: string): Reply => ({
  exitCode: 1,
  stderr: `Error: port ${hostPort(forward)} is already in use\n`,
});

export const smolvmModel = (heldBytes = 300 * 1024 * 1024) => {
  const vms = new Map<string, Vm>();
  const packs: string[] = [];
  const unrecorded = new Set<string>();

  const record = (name: string, vm: Vm) => ({
    name,
    state: vm.state,
    cpus: vm.sizes?.["--cpus"] ?? 2,
    memory_mib: vm.sizes?.["--mem"] ?? 2048,
    storage_gb: vm.sizes?.["--storage"] ?? null,
    ports: vm.forwards.length,
  });

  const taken = (name: string, forwards: readonly string[]) =>
    forwards.find((forward) =>
      [...vms].some(
        ([other, vm]) =>
          other !== name && live.has(vm.state) && vm.forwards.includes(forward)
      )
    );

  const systemctl = ({ args }: Call): Reply => {
    if (args[1] === "--property=MemoryCurrent") {
      const held = args.slice(3).map((scope) => {
        const { name } = scopeOf.exec(scope)?.groups ?? {};

        return name !== undefined && (vms.has(name) || unrecorded.has(name))
          ? String(heldBytes)
          : "[not set]";
      });

      return { stdout: `${held.join("\n\n")}\n` };
    }

    if (args[0] === "kill") {
      const { name } = scopeOf.exec(args.at(-1) ?? "")?.groups ?? {};

      unrecorded.delete(name ?? "");
    }

    return args[1] === "--property=LoadState" ? { stdout: "loaded\n" } : {};
  };

  const sized = (vm: Vm | undefined, args: readonly string[]) => {
    const given = (flag: SizeFlag) => {
      const [value] = valuesOf(args, flag);

      return value === undefined ? vm?.sizes?.[flag] : Number(value);
    };

    return {
      "--cpus": given("--cpus"),
      "--mem": given("--mem"),
      "--storage": given("--storage"),
    };
  };

  const create = (name: string, args: readonly string[]): Reply => {
    const [from] = valuesOf(args, "--from");
    const given = valuesOf(args, "-p");

    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/machine_spec.rs#L1111-L1239
    if (from?.endsWith(".smolmachine") === true) {
      const { vm } = decodePack(readFileSync(from, "utf8"));

      vms.set(name, {
        state: "created",
        forwards: given,
        sizes: sized(undefined, args),
        unpacked: vm,
      });

      return {};
    }

    vms.set(name, {
      state: "created",
      forwards: given,
    });

    return {};
  };

  const update = (vm: Vm, args: readonly string[]): Reply => {
    const removed = new Set(valuesOf(args, "--remove-port"));

    vm.sizes = sized(vm, args);

    vm.forwards = [
      ...vm.forwards.filter((forward) => !removed.has(forward)),
      ...valuesOf(args, "-p"),
    ];

    return {};
  };

  const booted = (vm: Vm): Reply => {
    vm.state = "running";

    return {};
  };

  const start = (name: string, vm: Vm): Reply => {
    const held = taken(name, vm.forwards);

    return held === undefined ? booted(vm) : inUse(held);
  };

  const remove = (name: string): Reply => {
    vms.delete(name);

    return {};
  };

  // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/pack.rs#L1099-L1118
  const pack = (args: readonly string[]): Reply => {
    const [from = ""] = valuesOf(args, "--from-vm");
    const [output = ""] = valuesOf(args, "-o");
    const vm = vms.get(from);

    if (vm === undefined) {
      return {
        exitCode: 1,
        stderr: `Error: vm not found: ${from}\n`,
      };
    }

    if (live.has(vm.state)) {
      return {
        exitCode: 1,
        stderr: `Error: agent operation failed: pack from VM: VM '${from}' is running. Stop it first with: smolvm machine stop --name ${from}\n`,
      };
    }

    writeFileSync(output, "stub");
    writeFileSync(
      `${output}.smolmachine`,
      JSON.stringify({
        vm: from,
        workspace: args.includes("--include-workspace"),
      })
    );
    packs.push(from);

    return {};
  };

  const smolvm = (call: Call): Reply => {
    const { args, stdin } = call;

    if (args[0] === "pack" && args[1] === "create") {
      return pack(args);
    }

    const [name = ""] = valuesOf(args, "--name");
    const vm = vms.get(name);
    const command = args[1] ?? "";

    if (command === "ls") {
      return {
        stdout: JSON.stringify(
          [...vms].map(([listed, each]) => record(listed, each))
        ),
      };
    }

    // https://github.com/smol-machines/smolvm/blob/v1.37.7/src/db/launch_admission/creation.rs#L28-L30
    if (command === "create" && vms.has(name)) {
      return {
        exitCode: 1,
        stderr:
          "Error: agent operation failed: admit VM startup: machine already exists or is being created\n",
      };
    }

    if (command === "create") {
      return create(name, args);
    }

    if (vm === undefined) {
      return {
        exitCode: 1,
        stderr: `Error: vm not found: ${name}\n`,
      };
    }

    switch (command) {
      case "data-dir": {
        return dataDir(call);
      }

      case "status": {
        return { stdout: JSON.stringify(record(name, vm)) };
      }

      case "update": {
        return update(vm, args);
      }

      case "resize": {
        vm.sizes = sized(vm, args);

        return {};
      }

      case "start": {
        return start(name, vm);
      }

      case "stop": {
        vm.state = "stopped";

        return {};
      }

      case "delete": {
        return remove(name);
      }

      case "exec": {
        return args.slice(args.indexOf("--") + 1).join(" ") === "cat"
          ? { stdout: stdin ?? "" }
          : {};
      }

      default: {
        return {};
      }
    }
  };

  const faults: Faults = {};

  const spawner = scripted((call) => {
    const fault = faults.reply?.(call);

    if (fault !== undefined) {
      return fault;
    }

    if (call.args[0] === "--version") {
      return { stdout: `smolvm ${minimumVersion}\n` };
    }

    return call.file === "systemctl" ? systemctl(call) : smolvm(call);
  });

  const orphanVmm = (name: string) => {
    vms.set(name, { state: "created", forwards: [] });
    unrecorded.add(name);
  };

  const vmmsLeft = () => [...unrecorded];

  const running = new Set<number>();

  const box = (uid: number | undefined = 0): Probes => ({
    uid,
    ended: (pid) => Effect.sync(() => !running.has(pid)),
    firstAclHolder: () => Effect.undefined,
  });

  return {
    vms,
    packs,
    spawner,
    faults,
    orphanVmm,
    vmmsLeft,
    running,
    box,
  };
};

export const prepared = (
  installed: readonly string[] = templates.map((template) => `${template}.zst`)
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* scratch;
    const prefix = path.join(dir, "smolvm", minimumVersion);

    const stateDir = yield* fs.makeTempDirectoryScoped({
      directory: "/tmp",
      prefix: "cbx-",
    });

    const disks = path.join(stateDir, "smolvm");

    yield* mkdir(disks);
    yield* write(path.join(disks, "storage.raw"), "storage");
    yield* write(path.join(disks, "overlay.qcow2"), "overlay");
    yield* mkdir(prefix);

    for (const file of installed) {
      yield* write(path.join(prefix, file), "");
    }

    const settings: Settings = {
      prefix,
      publishAddress: "100.64.0.10",
      ramBudgetMib: 4096,
      stateDir,
    };

    return settings;
  });
