import { createHash } from "node:crypto";
import path from "node:path";

import { TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect, Exit, Schema, Stream } from "effect";
import type { FileSystem } from "effect";

import { inTime } from "../../runtime.ts";
import type { SharedCopies } from "../../runtime.ts";
import { hash } from "../archives/archives.ts";
import { expect } from "../process.ts";
import type { cliIn } from "../process.ts";

export const format = "tvm:1";
const positive = Schema.Int.check(Schema.isGreaterThan(0));

const model = Schema.NonEmptyString.check(
  Schema.isMaxLength(16_384),
  Schema.isBase64()
);

export const checksum = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u)
);

const standalone = {
  arch: Schema.Literal("arm64"),
  diskFormat: Schema.Literal("asif"),
  hardwareModel: model,
};

const Descriptor = Schema.fromJsonString(
  Schema.Struct({
    ...standalone,
    release: Schema.NonEmptyString,
    capacityGB: positive,
    expanded: positive,
    disk: checksum,
    nvram: checksum,
    config: checksum,
  })
);

const decode = Schema.decodeUnknownEffect(Descriptor, {
  onExcessProperty: "error",
});

export const encode = Schema.encodeEffect(Descriptor);

type Verified = Parameters<SharedCopies["probe"]>[0];

export type Source = Verified & { readonly descriptor: typeof Descriptor.Type };

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/VMConfig.swift#L106-L163
const configuration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...standalone,
      version: positive,
      os: Schema.Literal("darwin"),
      ecid: Schema.NonEmptyString.check(Schema.isBase64()),
      cpuCountMin: positive,
      cpuCount: positive,
      memorySizeMin: positive,
      memorySize: positive,
      macAddress: Schema.NonEmptyString,
      display: Schema.Struct({
        width: positive,
        height: positive,
        unit: Schema.optionalKey(Schema.Literals(["pt", "px"])),
      }),
      displayRefit: Schema.optionalKey(Schema.Boolean),
    })
  ),
  { onExcessProperty: "error" }
);

const stopped = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      State: Schema.Literal("stopped"),
      DiskFormat: standalone.diskFormat,
      Disk: positive,
    })
  )
);

const hardwareProbe = `function run(argv) {
  ObjC.import("Foundation")
  const bundle = $.NSBundle.bundleWithPath("/System/Library/Frameworks/Virtualization.framework")
  if (!bundle.load) throw new Error("Cannot load Virtualization.framework")
  const HardwareModel = $.NSClassFromString("VZMacHardwareModel")
  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(argv[0], 0)
  const model = HardwareModel.alloc.initWithDataRepresentation(data)
  if (!model || model.isNil()) return "invalid"
  const supported = model.isSupported
  if (supported === true || supported === 1) return "supported"
  if (supported === false || supported === 0) return "unsupported"
  throw new Error("Unexpected isSupported result: " + String(supported))
}`;

const incompatible = () =>
  new TransferFailed({
    reason: "incompatible",
    message:
      "A shared Tart snapshot needs a stopped standalone macOS ASIF disk, matching Tart release and supported hardware model on Apple Silicon with macOS 26 or later",
  });

export const compatibility = Effect.fnUntraced(function* (
  run: Effect.Success<ReturnType<typeof cliIn>>["run"],
  release: string
) {
  const read = (binary: string, args: readonly string[]) =>
    run(binary, args, binary).pipe(
      Effect.flatMap((ran) => expect(ran, binary)),
      Effect.map(({ stdout }) => stdout.trim())
    );

  const host = yield* Effect.cachedWithTTL(
    Effect.all([
      read("/usr/bin/uname", ["-m"]),
      read("/usr/bin/sw_vers", ["-productVersion"]),
    ]),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero)
  );

  const supported = Effect.fnUntraced(
    function* (hardwareModel: string) {
      const [arch, os] = yield* host;

      if (arch !== "arm64" || !(Number(os.split(".")[0]) >= 26)) {
        return yield* incompatible();
      }

      const answer = yield* read("/usr/bin/osascript", [
        "-l",
        "JavaScript",
        "-e",
        hardwareProbe,
        hardwareModel,
      ]);

      if (answer !== "supported") {
        return yield* incompatible();
      }
    },
    inTime("Tart hardware check"),
    Effect.mapError(incompatible)
  );

  const source = Effect.fnUntraced(function* (
    copy: Verified
  ): Effect.fn.Return<Source, TransferFailed> {
    if (copy.format !== format || copy.compatibility.length > 32_768) {
      return yield* incompatible();
    }

    const descriptor = yield* decode(copy.compatibility).pipe(
      Effect.mapError(incompatible)
    );

    if (descriptor.release !== release) {
      return yield* incompatible();
    }

    yield* supported(descriptor.hardwareModel);

    return { ...copy, descriptor };
  });

  return { source, supported };
});

const configBudget = 64 * 1024;
const files = new Set(["disk.img", "nvram.bin", "config.json", "control.sock"]);

export const inspect = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  dir: string,
  info: string,
  release: string
) {
  const { Disk } = yield* stopped(info);

  const entries = yield* fs.readDirectory(dir);

  if (entries.some((name) => !files.has(name))) {
    return yield* incompatible();
  }

  const size = Effect.fnUntraced(function* (name: string) {
    const stat = yield* fs.lstat(path.join(dir, name));

    if (stat.type !== "File" || stat.size === 0n) {
      return yield* incompatible();
    }

    return Number(stat.size);
  });

  if ((yield* size("config.json")) > configBudget) {
    return yield* incompatible();
  }

  const { macAddress: _macAddress, ...config } = yield* fs
    .readFileString(path.join(dir, "config.json"))
    .pipe(Effect.flatMap(configuration));

  const digest = Effect.fnUntraced(function* (name: string) {
    const sha = createHash("sha256");
    yield* fs
      .stream(path.join(dir, name), { chunkSize: 4 * 1024 * 1024 })
      .pipe(Stream.runForEach((chunk) => Effect.sync(() => sha.update(chunk))));

    return sha.digest("hex");
  });

  return {
    release,
    arch: config.arch,
    diskFormat: config.diskFormat,
    hardwareModel: config.hardwareModel,
    capacityGB: Disk,
    expanded:
      (yield* size("disk.img")) + (yield* size("nvram.bin")) + configBudget,
    config: hash(JSON.stringify(config)),
    disk: yield* digest("disk.img"),
    nvram: yield* digest("nvram.bin"),
  };
}, Effect.mapError(incompatible));
