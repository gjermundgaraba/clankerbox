import { homedir } from "node:os";
import path from "node:path";

import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";
import type { FileSystem } from "effect";

import { files } from "../process.ts";
import type { Ran } from "../process.ts";

export type Call = (
  args: readonly string[],
  what: string,
  ok?: readonly number[]
) => Effect.Effect<Ran, Internal>;

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L4
const Info = Schema.fromJsonString(
  Schema.Struct({
    CPU: Schema.Int,
    Memory: Schema.Int,
    Disk: Schema.NullOr(Schema.Int),
    DiskFormat: Schema.Literals(["raw", "asif"]),
    State: Schema.Literals(["stopped", "running", "suspended"]),
  })
);

export type Info = typeof Info.Type;

const decodeInfo = Schema.decodeUnknownEffect(Info);

export const get = Effect.fnUntraced(function* (call: Call, vm: string) {
  const ran = yield* call(["get", vm, "--format", "json"], `get ${vm}`);

  return yield* decodeInfo(ran.stdout).pipe(
    Effect.mapError(
      (error) =>
        new Internal({
          message: `tart get ${vm} answered something unexpected: ${error.message}`,
        })
    )
  );
});

export type Home = ReturnType<typeof make>;

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L93
// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L141
export const standaloneFiles = [
  "config.json",
  "nvram.bin",
  "disk.img",
] as const;

const stacked = ["config.json", "nvram.bin", "overlay.asif", "manifest.json"];

const initialized = (entries: readonly string[]) => {
  const overlay = entries.includes("overlay.asif");

  if (overlay === entries.includes("disk.img")) {
    return;
  }

  const required = overlay ? stacked : standaloneFiles;

  return required.every((name) => entries.includes(name))
    ? required
    : undefined;
};

export const make = (
  fs: FileSystem.FileSystem,
  setting: string | undefined
) => {
  const home = setting ?? path.join(homedir(), ".tart");
  const vms = path.join(home, "vms");
  const directory = (vm: string) => path.join(vms, vm);

  const entry = (file: string) =>
    files(
      `couldn't inspect ${file}`,
      fs
        .lstat(file)
        .pipe(
          Effect.catchReason(
            "PlatformError",
            "NotFound",
            () => Effect.undefined
          )
        )
    );

  const absent = Effect.fnUntraced(function* (file: string) {
    if (yield* entry(file)) {
      return yield* new Internal({
        message: `Tart removal is incomplete: ${file} still exists`,
      });
    }
  });

  const layout = (vm: string) =>
    files(
      `couldn't read ${directory(vm)}`,
      fs.readDirectory(directory(vm)).pipe(
        Effect.map(initialized),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined)
      )
    );

  return {
    root: home,
    vms,
    directory,
    absent,
    removable: Effect.fnUntraced(function* (vm: string) {
      const info = yield* entry(directory(vm));

      if (info === undefined) {
        return false;
      }

      const required =
        info.type === "Directory" ? yield* layout(vm) : undefined;

      if (required === undefined) {
        return yield* new Internal({
          message: `Cannot verify a Tart VM at ${directory(vm)}. Inspect the directory before retrying deletion.`,
        });
      }

      for (const name of required) {
        const file = path.join(directory(vm), name);

        if ((yield* entry(file))?.type !== "File") {
          return yield* new Internal({
            message: `Cannot verify Tart file ${file}. Inspect it before retrying deletion.`,
          });
        }
      }

      return true;
    }),
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L48
    runLock: (vm: string) => path.join(directory(vm), "config.json"),
    // `tart list` and `tart get` ask `diskutil` for standalone ASIF disk capacity:
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/List.swift#L40-L48
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L35-L36
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L477-L484
    countsAsVm: (vm: string) =>
      Effect.map(layout(vm), (required) => required !== undefined),
  };
};
