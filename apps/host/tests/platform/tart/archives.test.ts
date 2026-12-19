import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { assert, expect } from "vite-plus/test";

import { archives } from "../../../src/platform/archives/archives.ts";
import { machineName, make } from "../../../src/platform/tart/tart.ts";
import { stateReadWait } from "../../../src/runtime.ts";
import { scriptedMac } from "../../scripted-mac.ts";
import type { ScriptedMac } from "../../scripted-mac.ts";
import { space, storage } from "../archives/store.ts";

const quiet = () => undefined;

const machine = {
  name: "dev",
  instance: "1".repeat(32),
  cpu: 6,
  memoryMiB: 12_288,
  diskGiB: 150,
};

const builder = { ...machine, handle: machineName("mac", machine) };

const output = {
  _tag: "reserved",
  scope: "tenant",
  instance: "2".repeat(32),
} as const;

const config = {
  version: 1,
  os: "darwin",
  arch: "arm64",
  diskFormat: "asif",
  ecid: "dGVzdA==",
  hardwareModel: "bW9kZWw=",
  cpuCountMin: 2,
  cpuCount: 4,
  memorySizeMin: 4_294_967_296,
  memorySize: 8_589_934_592,
  display: { width: 1024, height: 768 },
  macAddress: "aa:bb:cc:dd:ee:ff",
};

const fixture = Effect.fnUntraced(function* () {
  const { store, objects } = storage();

  const open = (mac: ScriptedMac, budget = 1_000_000) =>
    make(mac.settings, (local) =>
      archives(store, mac.settings.stateDir, budget, local)
    ).pipe(
      Effect.provide(mac.spawner.layer),
      Effect.map((runtime) => {
        assert.isDefined(runtime.shared);

        return { sizes: runtime.sizes, shared: runtime.shared };
      })
    );

  const a = scriptedMac(path.join(yield* scratch, "state"));
  const b = scriptedMac(path.join(yield* scratch, "state"));
  const mac = yield* open(a);

  a.vms.set(builder.handle, "stopped");
  const directory = a.dirOf(builder.handle);
  writeFileSync(path.join(directory, "config.json"), JSON.stringify(config));
  writeFileSync(path.join(directory, "disk.img"), "disk");
  writeFileSync(path.join(directory, "nvram.bin"), "nvram");

  const publish = mac.shared.publish(builder, output, quiet);

  return { a, b, open, directory, publish, objects };
});

layer(NodeServices.layer)((it) => {
  it.effect(
    "only publishes stopped standalone exports that survive a native round trip",
    () =>
      Effect.gen(function* () {
        const { a, directory, publish, objects } = yield* fixture();

        const saved = path.join(directory, "state.vzvmsave");
        writeFileSync(saved, "saved");
        expect(yield* Effect.flip(publish)).toMatchObject({
          reason: "incompatible",
        });
        rmSync(saved);
        const disk = path.join(directory, "disk.img");
        const overlay = path.join(directory, "overlay.asif");
        const manifest = path.join(directory, "manifest.json");
        rmSync(disk);
        writeFileSync(overlay, "disk");
        writeFileSync(manifest, "{}");
        expect(yield* Effect.flip(publish)).toMatchObject({
          reason: "incompatible",
        });
        rmSync(overlay);
        rmSync(manifest);
        writeFileSync(disk, "disk");
        const free = yield* space(directory, 1);
        expect(yield* Effect.flip(publish)).toMatchObject({ reason: "space" });
        free(1_000_000);

        expect(
          a.spawner.calls.filter(({ args }) => args[0] === "export")
        ).toHaveLength(0);
        a.hooks.imported = (vm) => {
          writeFileSync(path.join(a.dirOf(vm), "nvram.bin"), "nvrom");
        };

        expect(yield* Effect.flip(publish)).toMatchObject({
          reason: "integrity",
        });
        expect(a.vms.keys()).toStrictEqual([builder.handle]);
        expect(objects.size).toBe(0);
      })
  );

  it.effect(
    "an inconclusive hardware check doesn't rule out a host or poison the next probe",
    () =>
      Effect.gen(function* () {
        const { b, open, publish } = yield* fixture();
        const copy = yield* publish;
        const { shared } = yield* open(b);
        const probe = shared.probe(copy);
        b.hooks.macOS = { stdout: "26.junk" };
        expect((yield* Effect.flip(probe)).reason).toBe("access");
        delete b.hooks.macOS;
        b.hooks.hardware = { exitCode: 1 };
        expect((yield* Effect.flip(probe)).reason).toBe("access");
        b.hooks.hardware = { hangs: true };
        const waiting = yield* Effect.forkChild(Effect.flip(probe));
        yield* TestClock.adjust(stateReadWait);
        expect((yield* Fiber.join(waiting)).reason).toBe("interrupted");
        delete b.hooks.hardware;
        yield* probe;
      })
  );

  it.effect(
    "two private clones share one verified import across restart and reject changed warm content",
    () =>
      Effect.gen(function* () {
        const { b, open, publish, objects } = yield* fixture();
        const copy = yield* publish;
        const { shared, sizes } = yield* open(b);

        for (const incompatible of [
          { ...copy, format: "other" },
          {
            ...copy,
            compatibility: copy.compatibility.replace("bW9kZWw=", "dGVzdA=="),
          },
        ]) {
          expect(yield* Effect.flip(shared.probe(incompatible))).toMatchObject({
            reason: "incompatible",
          });
          expect(
            yield* Effect.flip(shared.make(machine, incompatible, quiet))
          ).toMatchObject({ reason: "incompatible" });
        }

        yield* shared.probe(copy);

        const [first, second] = yield* Effect.all(
          [
            shared.make(machine, copy, quiet),
            shared.make(
              { ...machine, name: "second", instance: "3".repeat(32) },
              copy,
              quiet
            ),
          ],
          { concurrency: 2 }
        );

        expect(first.handle).not.toBe(second.handle);
        expect(
          yield* sizes({ ...machine, handle: first.handle })
        ).toStrictEqual(first.sizes);
        const cached = b.vms.keys().find((vm) => !b.runs.has(vm));
        assert.isDefined(cached);
        expect(b.vms.get(cached)).toBe("stopped");
        expect(
          b.spawner.calls.filter(({ args }) => args[0] === "import")
        ).toHaveLength(1);

        const disk = (vm: string) => path.join(b.dirOf(vm), "disk.img");
        const contents = (vm: string) => readFileSync(disk(vm), "utf8");
        expect(contents(first.handle)).toBe("disk");
        writeFileSync(disk(first.handle), "private");
        expect(contents(second.handle)).toBe("disk");
        expect(contents(cached)).toBe("disk");
        b.vms.delete(second.handle);
        const archive = objects.get(copy.instance);
        assert.isDefined(archive);
        objects.clear();
        const restarted = yield* open(b);
        const next = { ...machine, name: "next", instance: "4".repeat(32) };
        const use = restarted.shared.make(next, copy, quiet);

        const damaged = Effect.gen(function* () {
          expect(yield* Effect.flip(use)).toMatchObject({
            reason: "integrity",
          });
          expect(existsSync(b.dirOf(cached))).toBe(false);
        });

        b.hooks.get = () => ({ exitCode: 1, stderr: "diskutil unavailable" });
        expect(yield* Effect.flip(use)).toMatchObject({ reason: "access" });
        delete b.hooks.get;
        const warm = yield* use;
        expect(contents(warm.handle)).toBe("disk");
        expect(contents(first.handle)).toBe("private");
        b.vms.delete(warm.handle);
        b.hooks.get = () => ({
          stdout: JSON.stringify({
            CPU: 4,
            Memory: 8192,
            Disk: null,
            DiskFormat: "asif",
            State: "stopped",
          }),
        });
        expect(yield* Effect.flip(use)).toMatchObject({ reason: "access" });
        writeFileSync(disk(cached), "edit");
        yield* damaged;
        delete b.hooks.get;

        objects.set(copy.instance, archive);
        b.hooks.imported = (vm) => {
          writeFileSync(
            path.join(b.dirOf(vm), "config.json"),
            JSON.stringify({ ...config, ecid: "Zm9v" })
          );
        };

        yield* damaged;
        delete b.hooks.imported;
        b.vms.delete((yield* use).handle);
        writeFileSync(path.join(b.dirOf(cached), "config.json"), "{");
        b.hooks.get = () => ({ exitCode: 1, stderr: "invalid JSON" });
        yield* damaged;
        delete b.hooks.get;
        const repaired = yield* use;
        b.vms.delete(repaired.handle);
        rmSync(path.join(b.dirOf(cached), "nvram.bin"));
        yield* damaged;
        expect(contents((yield* use).handle)).toBe("disk");
      })
  );

  it.effect(
    "a late VM limit cannot move placement; Tart still reports a refused CPU size",
    () =>
      Effect.gen(function* () {
        const { b, open, publish } = yield* fixture();
        const copy = yield* publish;
        const { shared } = yield* open(b);
        expect(
          yield* Effect.flip(shared.make({ ...machine, cpu: 1 }, copy, quiet))
        ).toMatchObject({ _tag: "Unsizable" });
        b.hooks.kickstart = (vm) => {
          b.exited.set(vm, 1);
          writeFileSync(
            b.logOf(vm),
            "The number of VMs exceeds the system limit"
          );
        };

        const late = yield* Effect.flip(
          shared.make({ ...machine, name: "limit" }, copy, quiet)
        );

        expect(late._tag).toBe("Internal");
        expect(late.message).toMatch(/limit.*retry/u);
        expect(b.runs.size).toBe(0);
      })
  );

  it.effect(
    "recovery leaves surviving native operations and other VMs alone; only completed imports survive restart",
    () =>
      Effect.gen(function* () {
        const { b, open, publish } = yield* fixture();
        const copy = yield* publish;
        const { shared } = yield* open(b);
        const made = yield* shared.make(machine, copy, quiet);
        const staged = path.resolve(b.dirOf(".."), ".clankerbox-mac");
        const [marker] = readdirSync(staged);
        assert.isDefined(marker);
        const source = b.vms.keys().find((vm) => vm !== made.handle);
        assert.isDefined(source);
        const partial = path.join(staged, marker.replace(".ready", ".partial"));
        const record = path.join(staged, marker);
        rmSync(record);
        mkdirSync(record);
        expect(yield* Effect.flip(open(b))).toMatchObject({ reason: "access" });
        expect(b.vms.has(source)).toBe(true);
        rmSync(record, { recursive: true });
        writeFileSync(partial, "partial");
        b.vms.set(source.replace("mac", "other"), "stopped");

        const exporting = partial.replace(".partial", ".tvm");
        writeFileSync(exporting, "exporting");

        for (const args of [
          `tart import ${partial} ${source}`,
          `tart export ${made.handle} ${exporting}`,
        ]) {
          b.elsewhere.add({ name: "tart", args });
          expect(yield* Effect.flip(open(b))).toMatchObject({
            reason: "interrupted",
          });
          expect(existsSync(partial)).toBe(true);
          expect(existsSync(exporting)).toBe(true);
          expect(b.vms.has(source)).toBe(true);
          b.elsewhere.clear();
        }

        b.hooks.delete = () => ({ exitCode: 2 });
        expect(yield* Effect.flip(open(b))).toMatchObject({ reason: "access" });
        expect(b.vms.has(source)).toBe(true);
        delete b.hooks.delete;

        rmSync(path.join(b.dirOf(source), "config.json"));
        b.elsewhere.add({
          name: "tart",
          args: `tart run --no-graphics ${source}`,
        });
        expect(yield* Effect.flip(open(b))).toMatchObject({
          reason: "interrupted",
        });
        expect(existsSync(b.dirOf(source))).toBe(true);
        b.elsewhere.clear();
        const restarted = yield* open(b);
        expect(readdirSync(staged)).toStrictEqual([]);
        expect(existsSync(b.dirOf(source))).toBe(false);
        yield* restarted.shared.make({ ...machine, name: "next" }, copy, quiet);

        b.elsewhere.add({ name: "tart", args: `tart clone ${source} another` });
        expect(yield* Effect.flip(open(b, 1))).toMatchObject({
          reason: "interrupted",
        });
        expect(b.vms.has(source)).toBe(true);
        b.elsewhere.clear();
        yield* open(b, 1);
        expect(b.vms.has(source)).toBe(false);
        expect(b.vms.has(source.replace("mac", "other"))).toBe(true);
        expect(b.vms.get(made.handle)).toBe("running");
      })
  );
});
