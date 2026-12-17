import { homedir } from "node:os";
import path from "node:path";

import type { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";
import type { FileSystem } from "effect";

import { files } from "../process.ts";

export interface Home {
  readonly root: string;
  readonly vms: string;
  readonly directory: (vm: string) => string;
  readonly runLock: (vm: string) => string;
  readonly countsAsVm: (vm: string) => Effect.Effect<boolean, Internal>;
}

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
): Home => {
  const home = setting ?? path.join(homedir(), ".tart");
  const vms = path.join(home, "vms");
  const directory = (vm: string) => path.join(vms, vm);

  return {
    root: home,
    vms,
    directory,
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L48
    runLock: (vm) => path.join(directory(vm), "config.json"),
    // `tart list` and `tart get` ask `diskutil` for standalone ASIF disk capacity:
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/List.swift#L40-L48
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L35-L36
    // https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMDirectory.swift#L477-L484
    countsAsVm: (vm) =>
      files(
        `couldn't read ${directory(vm)}`,
        fs.readDirectory(directory(vm)).pipe(
          Effect.map((names) => new Set(names)),
          Effect.catchReason("PlatformError", "NotFound", () =>
            Effect.succeed(new Set<string>())
          )
        )
      ).pipe(Effect.map(initialized)),
  };
};
