import { TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";
import type { FileSystem } from "effect";

import { failure, localError } from "../archives/archives.ts";

const platform = "linux/amd64";
export const sharedVersion = "1.37.7";
export const compatibility = `smolvm:${sharedVersion}:${platform}`;
export const format = "smolmachine:4";

const manifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      platform: Schema.Literal(platform),
      host_platform: Schema.Literal(platform),
      smolvm_version: Schema.Literal(sharedVersion),
    })
  )
);

export const incompatible = () =>
  new TransferFailed({
    reason: "incompatible",
    message: `This host requires a ${platform} pack from smolvm ${sharedVersion}`,
  });

// https://github.com/smol-machines/smolvm/blob/v1.37.7/crates/smolvm-pack/src/format.rs#L221-L252
// https://github.com/smol-machines/smolvm/blob/v1.37.7/crates/smolvm-pack/src/packer.rs#L978-L1030
const footerSize = 64;
const maxManifest = 16n * 1024n * 1024n;

export const validatePack = (fs: FileSystem.FileSystem) =>
  Effect.fnUntraced(
    function* (path: string) {
      const file = yield* fs.open(path);
      const end = (yield* file.stat).size - BigInt(footerSize);
      const footer = Buffer.alloc(footerSize);

      if (end < 0n) {
        return yield* incompatible();
      }

      if ((yield* file.read(footer, { position: end })) !== footerSize) {
        return yield* failure("access");
      }

      if (
        footer.toString("utf8", 0, 8) !== "SMOLPACK" ||
        footer.readUInt32LE(8) !== 4
      ) {
        return yield* incompatible();
      }

      const offset = footer.readBigUInt64LE(36);
      const size = footer.readBigUInt64LE(44);

      if (
        footer.readBigUInt64LE(20) !== 0n ||
        offset !== footer.readBigUInt64LE(28) ||
        offset + size !== end ||
        size > maxManifest
      ) {
        return yield* incompatible();
      }

      const json = Buffer.alloc(Number(size));

      if ((yield* file.read(json, { position: offset })) !== json.length) {
        return yield* failure("access");
      }

      yield* manifest(json.toString());
    },
    Effect.scoped,
    Effect.catchTags({
      PlatformError: (error) => Effect.fail(localError(error)),
      SchemaError: () => Effect.fail(incompatible()),
    })
  );
