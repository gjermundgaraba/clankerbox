import { homedir } from "node:os";
import path from "node:path";

import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";
import type { FileSystem } from "effect";

import { files } from "../process.ts";

export type Home = ReturnType<typeof make>;

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L93
// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L141
const initialized = (entries: ReadonlySet<string>): boolean => {
  if (!entries.has("config.json") || !entries.has("nvram.bin")) {
    return false;
  }

  const overlaid = entries.has("overlay.asif");

  return entries.has("disk.img")
    ? !overlaid
    : overlaid && entries.has("manifest.json");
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

  const countsAsVm = (vm: string) =>
    files(
      `couldn't read ${directory(vm)}`,
      fs.readDirectory(directory(vm)).pipe(
        Effect.map((names) => initialized(new Set(names))),
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed(false)
        )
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

      if (info.type !== "Directory" || !(yield* countsAsVm(vm))) {
        return yield* new Internal({
          message: `Cannot verify a Tart VM at ${directory(vm)}. Inspect the directory before retrying deletion.`,
        });
      }

      return true;
    }),
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L48
    runLock: (vm: string) => path.join(directory(vm), "config.json"),
    // `tart list` and `tart get` ask `diskutil` for standalone ASIF disk capacity:
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/List.swift#L40-L48
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L35-L36
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L477-L484
    countsAsVm,
  };
};
