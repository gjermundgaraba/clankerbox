import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, FileSystem } from "effect";

import { validatePack } from "../../../src/platform/smolvm/pack.ts";

const sidecar = (host: string, version: number) => {
  const manifest = Buffer.from(
    JSON.stringify({
      host_platform: host,
      platform: "linux/amd64",
      smolvm_version: "1.37.7",
    })
  );

  const footer = Buffer.alloc(64);
  footer.write("SMOLPACK");
  footer.writeUInt32LE(version, 8);
  footer.writeBigUInt64LE(1n, 28);
  footer.writeBigUInt64LE(1n, 36);
  footer.writeBigUInt64LE(BigInt(manifest.length), 44);

  return Buffer.concat([Buffer.from([1]), manifest, footer]);
};

layer(NodeServices.layer)((it) => {
  it.effect(
    "the native sidecar must target this pack version and host architecture",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pack = path.join(yield* scratch, "machine.smolmachine");
        const validate = validatePack(fs);
        yield* fs.writeFile(pack, sidecar("linux/amd64", 4));
        yield* validate(pack);

        for (const mismatch of [
          sidecar("linux/arm64", 4),
          sidecar("linux/amd64", 3),
        ]) {
          yield* fs.writeFile(pack, mismatch);
          expect((yield* Effect.flip(validate(pack))).reason).toBe(
            "incompatible"
          );
        }
      })
  );
});
