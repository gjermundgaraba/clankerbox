import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import {
  mkdir,
  scratch,
  write,
  writeBytes,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";

import { readSnapshotFile } from "../src/snapshot-file.ts";

const script = "#!/bin/sh\necho set up\n";

const fields = {
  source: "source: {type: base, platform: linux, name: ubuntu}",
  cpu: "cpu: 3",
  memory: "memoryMiB: 3072",
  disk: "diskGiB: 30",
};

const yaml = (lines: Record<string, string>) =>
  `${Object.values(lines).join("\n")}\n`;

const written = (name: string, contents: string) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const file = path.join(dir, name);

    yield* write(file, contents);

    return { dir, file };
  });

const refusal = (name: string, contents: string) =>
  Effect.gen(function* () {
    const { file } = yield* written(name, contents);
    const error = yield* Effect.flip(readSnapshotFile(file));

    return { file, error };
  });

const fileRefusals = [
  {
    case: "a missing field",
    name: "web.yaml",
    contents: yaml({ ...fields, cpu: "" }),
    message: "cpu: missing",
  },
  {
    case: "the old setup field",
    name: "web.yaml",
    contents: yaml({ ...fields, setup: "setup: ./install.sh" }),
    message: "setup: not a known field",
  },
  {
    case: "the old timeout",
    name: "web.yaml",
    contents: yaml({ ...fields, setupTimeout: "setupTimeout: 15m" }),
    message: "setupTimeout: not a known field",
  },
  {
    case: "a typo in a build step",
    name: "web.yaml",
    contents: yaml({
      ...fields,
      build: "build: {script: build.sh, timeout: 60}",
    }),
    message: "build.timeout: not a known field",
  },
  {
    case: "environment values in YAML",
    name: "web.yaml",
    contents: yaml({ ...fields, env: "env: {TOKEN: private-marker}" }),
    message: "env: not a known field",
  },
  {
    case: "a stem that isn't a name",
    name: "Bad_Name.yaml",
    contents: yaml(fields),
    message:
      "its stem names the snapshot: a name is 1 to 62 characters: it starts with a letter, then letters, digits and '-', with no '--' and no '-' at the end",
  },
  {
    case: "a name that isn't YAML's",
    name: "web.json",
    contents: yaml(fields),
    message: "a snapshot file's name ends .yaml or .yml",
  },
  {
    case: "broken YAML",
    name: "web.yaml",
    contents: "env: !private-marker\n",
    message: "invalid YAML",
  },
  {
    case: "YAML that isn't a mapping",
    name: "web.yaml",
    contents: "- ubuntu\n",
    message: "Expected object",
  },
];

layer(NodeServices.layer)((it) => {
  it.effect(
    "a named snapshot reads both scripts relative to its file and sends only the supplied timeout",
    () =>
      Effect.gen(function* () {
        const { dir, file } = yield* written(
          "web.yml",
          yaml({
            ...fields,
            build: "build: {script: scripts/build.sh, timeoutSeconds: 900}",
            beforeSnapshot: "beforeSnapshot: {script: ./finish.sh}",
          })
        );

        yield* mkdir(path.join(dir, "scripts"));
        yield* write(path.join(dir, "scripts", "build.sh"), script);
        yield* write(path.join(dir, "finish.sh"), "sync");

        expect(yield* readSnapshotFile(file)).toStrictEqual({
          name: "web",
          source: { type: "base", platform: "linux", name: "ubuntu" },
          cpu: 3,
          memoryMiB: 3072,
          diskGiB: 30,
          build: { script, timeoutSeconds: 900 },
          beforeSnapshot: { script: "sync" },
        });
      })
  );

  for (const { case: what, name, contents, message } of fileRefusals) {
    it.effect(`${what} is Invalid with the file`, () =>
      Effect.gen(function* () {
        const { file, error } = yield* refusal(name, contents);

        expect(error).toStrictEqual(
          new Invalid({ message: `snapshot file ${file}: ${message}`, file })
        );
      })
    );
  }

  it.effect("a file that isn't there is Invalid with the file", () =>
    Effect.gen(function* () {
      const file = path.join(yield* scratch, "web.yaml");

      expect(yield* Effect.flip(readSnapshotFile(file))).toStrictEqual(
        new Invalid({
          message: `snapshot file ${file}: no such file or directory`,
          file,
        })
      );
    })
  );

  it.effect(
    "only a UTF-8 script file is accepted, not a directory with setup.sh",
    () =>
      Effect.gen(function* () {
        const { dir, file } = yield* written(
          "web.yaml",
          yaml({ ...fields, build: "build: {script: install}" })
        );

        const target = path.join(dir, "install");
        const refused = Effect.flip(readSnapshotFile(file));

        expect(yield* refused).toMatchObject({ file: target, _tag: "Invalid" });
        yield* writeBytes(target, new Uint8Array([255]));
        expect(yield* refused).toMatchObject({ file: target, _tag: "Invalid" });
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(target);
        yield* mkdir(target);
        yield* write(path.join(target, "setup.sh"), script);
        expect(yield* refused).toMatchObject({ file: target, _tag: "Invalid" });
      })
  );
});
