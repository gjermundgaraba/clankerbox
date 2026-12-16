import type { SnapshotRequest } from "@gjermundgaraba/clankerbox-sdk";
import {
  describeFileError,
  describeIssues,
  Invalid,
  Name,
  readSetup,
  SnapshotSource,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Path, Schema } from "effect";
import { Yaml } from "effect/encoding";

import { parseSeconds } from "./units.ts";

const SnapshotFile = Schema.Struct({
  source: SnapshotSource,
  ...Sizes.fields,
  setupTimeout: Schema.optionalKey(Schema.String),
  setup: Schema.optionalKey(Schema.NonEmptyString),
});

const decodeSnapshotFile = Schema.decodeUnknownEffect(SnapshotFile);

const decodeName = Schema.decodeUnknownEffect(Name);

const extensions = new Set([".yaml", ".yml"]);

export const readSnapshotFile = (
  file: string
): Effect.Effect<SnapshotRequest, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const invalid = (message: string) =>
      new Invalid({ message: `snapshot file ${file}: ${message}`, file });

    const extension = path.extname(file);

    if (!extensions.has(extension)) {
      return yield* invalid("a snapshot file's name ends .yaml or .yml");
    }

    const name = yield* decodeName(path.basename(file, extension)).pipe(
      Effect.mapError((error) =>
        invalid(`its stem names the snapshot: ${describeIssues(error)}`)
      )
    );

    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((error) => invalid(describeFileError(error))));

    const parsed = yield* Effect.fromResult(Yaml.parse(text)).pipe(
      Effect.mapError(({ message }) => invalid(message))
    );

    const { setup, setupTimeout, ...fields } = yield* decodeSnapshotFile(
      parsed,
      {
        onExcessProperty: "error",
        errors: "all",
      }
    ).pipe(Effect.mapError((error) => invalid(describeIssues(error))));

    if (setup === undefined) {
      if (setupTimeout !== undefined) {
        return yield* invalid("setupTimeout requires setup");
      }

      return { name, ...fields };
    }

    const timeoutSeconds =
      setupTimeout === undefined
        ? undefined
        : yield* parseSeconds("setupTimeout", setupTimeout).pipe(
            Effect.mapError(({ message }) => invalid(message))
          );

    const script = yield* readSetup(path.resolve(path.dirname(file), setup));

    return {
      name,
      ...fields,
      setup:
        timeoutSeconds === undefined ? { script } : { script, timeoutSeconds },
    };
  });
