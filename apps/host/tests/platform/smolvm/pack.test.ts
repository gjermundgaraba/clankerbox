import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { assert, describe } from "vite-plus/test";

import { archives } from "../../../src/platform/archives/archives.ts";
import { validatePack } from "../../../src/platform/smolvm/pack.ts";
import {
  machineName,
  make,
  pathsIn,
} from "../../../src/platform/smolvm/smolvm.ts";
import { prepared, smolvmModel } from "../../smolvm-model.ts";
import { storage } from "../archives/store.ts";

const quiet = () => undefined;

const sidecar = (host: string, version: number, size = 1) => {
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
  footer.writeBigUInt64LE(BigInt(size), 28);
  footer.writeBigUInt64LE(BigInt(size), 36);
  footer.writeBigUInt64LE(BigInt(manifest.length), 44);

  return Buffer.concat([Buffer.alloc(size, 1), manifest, footer]);
};

layer(NodeServices.layer)((it) => {
  it.effect(
    "the native sidecar must target this pack version and host architecture",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pack = path.join(yield* scratch, "machine.smolmachine");
        const validate = validatePack(fs);
        expect((yield* Effect.flip(validate(pack))).reason).toBe("access");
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

const standIn = `#!/bin/sh
set -eu
case "$1" in
  --version) echo smolvm 1.37.7 ;;
  machine)
    test -z "\${SMOLVM_BOOT_BINARY-}"
    case "$2" in
      status) echo '{"state":"stopped"}' ;;
      create) test "$5" = --from; cmp "$6" "$HOME/source"; touch "$HOME/$4.created" ;;
      start) mv "$HOME/$4.created" "$HOME/$4.running" ;;
      *) exit 1 ;;
    esac ;;
  pack)
    touch "$7"
    if test -f "$HOME/full"; then
      echo 'No space left on device' >&2
      exit 1
    fi
    if ! test -f "$HOME/started"; then
      touch "$TMPDIR/assets.tar.zst" "$SMOLVM_PACK_STAGING/layers"
      echo $$ > "$HOME/started"
      exec sleep 30
    fi
    test "$SMOLVM_BOOT_BINARY" = "$0-bin"
    test "$TMPDIR" = "$(dirname "$7")"
    test "$SMOLVM_PACK_STAGING" = "$TMPDIR"
    ! kill -0 "$(cat "$HOME/started")" 2>/dev/null || exit 1
    cp "$HOME/source" "$7.smolmachine" ;;
  *) exit 1 ;;
esac`;

describe.runIf(process.platform === "linux" && process.arch === "x64")(
  "shared smolvm",
  () => {
    layer(NodeServices.layer)((it) => {
      it.effect(
        "a timed-out pack exits and yields to a multipart publication that boots cold and warm",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const settings = yield* prepared();
            const binary = path.join(settings.prefix, "smolvm");
            yield* fs.writeFileString(binary, standIn, { mode: 0o755 });
            const { dataDir } = pathsIn(settings.stateDir);
            const bytes = sidecar("linux/amd64", 4, 16 * 1024 * 1024);
            yield* fs.writeFile(path.join(dataDir, "source"), bytes);

            const { store, objects } = storage();

            const archive = yield* archives(
              store,
              settings.stateDir,
              bytes.length,
              { suffix: ".smolmachine", validate: validatePack(fs) }
            );

            const { shared } = yield* make(
              settings,
              smolvmModel().box(),
              archive
            );

            assert.isDefined(shared);
            const builder = { name: "builder", instance: "a".repeat(32) };

            const publish = (instance: string) =>
              shared.publish(
                { ...builder, handle: machineName(builder) },
                { _tag: "reserved", instance, scope: store.scope },
                quiet
              );

            const first = yield* Effect.forkChild(publish("1".repeat(32)));

            while (!(yield* fs.exists(path.join(dataDir, "started")))) {
              if (first.pollUnsafe() !== undefined) {
                yield* Fiber.join(first);

                return yield* Effect.die("pack exited before the stall");
              }
            }

            const next = yield* Effect.forkChild(publish("2".repeat(32)));
            yield* TestClock.adjust("1 hour");
            expect(yield* Effect.flip(Fiber.join(first))).toMatchObject({
              reason: "interrupted",
            });
            const copy = yield* Fiber.join(next);
            expect(
              yield* fs.readDirectory(path.join(settings.stateDir, "exports"))
            ).toStrictEqual([]);
            expect(copy.bytes).toBe(bytes.length);
            yield* shared.probe(copy);

            const clone = (name: string) =>
              shared.make(
                {
                  name,
                  instance: name.repeat(32),
                  cpu: 2,
                  memoryMiB: 2048,
                  diskGiB: 20,
                },
                copy,
                quiet
              );

            for (const name of ["b", "c"]) {
              const { handle } = yield* clone(name);
              expect(
                yield* fs.exists(path.join(dataDir, `${handle}.running`))
              ).toBe(true);
              objects.clear();
            }

            yield* fs.writeFileString(path.join(dataDir, "full"), "");
            expect(yield* Effect.flip(publish("3".repeat(32)))).toMatchObject({
              reason: "space",
            });
          })
      );
    });
  }
);
