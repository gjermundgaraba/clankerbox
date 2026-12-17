import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { SnapshotOperation } from "@gjermundgaraba/clankerbox-sdk";
import { mkdir, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  hostKeySetup,
  running,
} from "@gjermundgaraba/clankerbox-server/testing";
import { Effect, Schema } from "effect";
import { expect, vi } from "vite-plus/test";

import { writeConfig, cli, decodeJsonError } from "./support.ts";

vi.setConfig({ testTimeout: 30_000 });

const http = NodeHttpClient.layerNodeHttp;

const home = (dir: string, name: string, url: string) =>
  Effect.gen(function* () {
    const root = path.join(dir, name);

    yield* mkdir(path.join(root, ".config", "clankerbox"));
    yield* writeConfig(path.join(root, ".config", "clankerbox"), url);

    return (args: readonly string[]) =>
      cli(args, { http, env: { HOME: root } });
  });

const webFile = (cpu: number) =>
  `source: {type: base, name: ubuntu, platform: linux}\ncpu: ${cpu}\nmemoryMiB: 4096\ndiskGiB: 80\nsetupTimeout: 90s\nsetup: ../recipes/web\n`;

const writeSnapshot = (dir: string, contents: string) =>
  Effect.gen(function* () {
    const recipe = path.join(dir, "recipes", "web");
    const file = path.join(dir, "snapshots", "web.yaml");

    yield* mkdir(recipe);
    yield* mkdir(path.dirname(file));
    yield* write(
      path.join(recipe, "setup.sh"),
      `#!/bin/sh\nset -eu\n${hostKeySetup}`
    );
    yield* write(file, contents);

    return file;
  });

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "build reads the file again, and follow answers for one operation even after a failed replacement",
    () =>
      Effect.gen(function* () {
        const { dir, url } = yield* Effect.orDie(running());
        const run = yield* home(dir, "client", url);
        const file = yield* writeSnapshot(dir, webFile(2));
        const first = yield* run(["snapshot", "build", file, "--no-wait"]);
        expect(first.code, first.stderr).toBe(0);
        const requestId = first.stderr.split(" ").at(-1)!;

        const receipt = yield* run([
          "operation",
          "lookup",
          requestId,
          "--json",
        ]);

        expect(JSON.parse(receipt.stdout)).toMatchObject({ id: first.stdout });
        const published = yield* run(["operation", "follow", first.stdout]);
        expect(published.code, published.stderr).toBe(0);
        expect(published.stdout).toContain("published");

        yield* write(file, webFile(4));
        const rebuilt = yield* run(["snapshot", "build", file, "--json"]);
        expect(JSON.parse(rebuilt.stdout)).toMatchObject({
          status: "published",
          name: "web",
        });

        yield* write(
          path.join(dir, "recipes", "web", "setup.sh"),
          "#!/bin/sh\necho secret-marker >&2\nexit 7\n"
        );

        const failed = yield* run([
          "snapshot",
          "build",
          file,
          "--request-id",
          "bad-setup",
          "--json",
        ]);

        expect(failed.code).toBe(1);
        expect(failed.stdout + failed.stderr).not.toContain("secret-marker");
        expect(decodeJsonError(failed.stdout).error).toMatchObject({
          action: "createSnapshot",
          requestId: "bad-setup",
        });

        const failedOp = yield* run([
          "operation",
          "lookup",
          "bad-setup",
          "--json",
        ]);

        const known = yield* Schema.decodeEffect(
          Schema.fromJsonString(SnapshotOperation)
        )(failedOp.stdout);

        const detail = yield* run(["operation", "get", known.id, "--json"]);
        expect(JSON.parse(detail.stdout)).toMatchObject({
          status: "failed",
          step: "setup",
        });

        const original = yield* run([
          "operation",
          "follow",
          first.stdout,
          "--json",
        ]);

        expect(JSON.parse(original.stdout)).toMatchObject({
          id: first.stdout,
          status: "published",
        });

        const got = yield* run(["snapshot", "get", "web", "--json"]);
        expect(JSON.parse(got.stdout)).toMatchObject({
          name: "web",
          current: {
            origin: { type: "base", name: "ubuntu" },
            platform: "linux",
            cpu: 4,
            memoryMiB: 4096,
            diskGiB: 80,
          },
        });
        const text = yield* run(["snapshot", "get", "web"]);
        expect(text.stdout).toMatch(
          /^web\s+linux\s+base:ubuntu\s+4\s+4G\s+80G\s+/mu
        );
      })
  );

  it.effect(
    "a file missing a field is Invalid with its file, before a request",
    () =>
      Effect.gen(function* () {
        const { dir, url } = yield* Effect.orDie(running());
        const run = yield* home(dir, "client", url);

        const file = yield* writeSnapshot(
          dir,
          webFile(2).replace("cpu: 2", "")
        );

        const missing = yield* run(["snapshot", "build", file, "--json"]);

        const listed = yield* run(["snapshot", "list"]);

        expect(missing.code).toBe(1);
        expect(decodeJsonError(missing.stdout).error).toMatchObject({
          tag: "Invalid",
          file,
          message: `snapshot file ${file}: cpu: missing`,
        });
        expect(listed.stderr).toBe("clankerbox: no snapshots to list");
      })
  );

  it.effect("snapshot list reads the server, from any client home", () =>
    Effect.gen(function* () {
      const { dir, url } = yield* Effect.orDie(running());
      const builder = yield* home(dir, "builder", url);
      const other = yield* home(dir, "other", url);
      const file = yield* writeSnapshot(dir, webFile(2));

      const empty = yield* other(["snapshot", "list"]);
      const built = yield* builder(["snapshot", "build", file]);

      const child = path.join(dir, "child.yaml");
      yield* write(
        child,
        "source: {type: snapshot, name: web}\ncpu: 2\nmemoryMiB: 4096\ndiskGiB: 80\n"
      );
      const derived = yield* other(["snapshot", "build", child]);
      expect(derived.code, derived.stderr).toBe(0);
      const listed = yield* other(["snapshot", "list"]);
      const deleted = yield* other(["snapshot", "delete", "web"]);
      const after = yield* builder(["snapshot", "list"]);

      expect(empty).toMatchObject({
        code: 0,
        stdout: "",
        stderr: "clankerbox: no snapshots to list",
      });
      expect(built.code).toBe(0);
      expect(listed.stdout).toMatch(/^web\s+linux\s+base:ubuntu\s+/mu);
      expect(listed.stdout).toMatch(/^child\s+linux\s+snapshot:web\s+/mu);
      expect(deleted).toMatchObject({ code: 0, stdout: "web" });
      expect(after.stdout).toMatch(/^child\s+linux\s+snapshot:web\s+/mu);
      expect(after.stdout).not.toMatch(/^web\s/mu);
    })
  );
});
