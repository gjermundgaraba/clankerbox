import type { Invalid, SnapshotRequest } from "@gjermundgaraba/clankerbox-sdk";
import {
  BuildScript,
  readSetup,
  SnapshotSource,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
import type { FileSystem } from "effect";
import { Effect, Path, Schema } from "effect";

import { namedFile } from "./named-file.ts";

const scriptFile = Schema.optionalKey(
  Schema.Struct({
    ...BuildScript.fields,
    script: BuildScript.fields.script.check(Schema.isNonEmpty()),
  })
);

const SnapshotFile = Schema.Struct({
  source: SnapshotSource,
  ...Sizes.fields,
  build: scriptFile,
  beforeSnapshot: scriptFile,
});

const read = namedFile("snapshot", SnapshotFile);

export const readSnapshotFile = (
  file: string
): Effect.Effect<SnapshotRequest, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { name, fields } = yield* read(file);
    const { build, beforeSnapshot, ...disk } = fields;

    const load = (step: BuildScript) =>
      Effect.map(
        readSetup(path.resolve(path.dirname(file), step.script)),
        (script) => ({ ...step, script })
      );

    return {
      name,
      ...disk,
      ...(build && { build: yield* load(build) }),
      ...(beforeSnapshot && { beforeSnapshot: yield* load(beforeSnapshot) }),
    };
  });
