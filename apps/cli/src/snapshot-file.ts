import type { Invalid, SnapshotRequest } from "@gjermundgaraba/clankerbox-sdk";
import {
  readSetup,
  SnapshotSource,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";
import type { FileSystem } from "effect";
import { Effect, Path, Schema } from "effect";

import { namedFile } from "./named-file.ts";
import { parseSeconds } from "./units.ts";

const SnapshotFile = Schema.Struct({
  source: SnapshotSource,
  ...Sizes.fields,
  setupTimeout: Schema.optionalKey(Schema.String),
  setup: Schema.optionalKey(Schema.NonEmptyString),
});

const read = namedFile("snapshot", SnapshotFile);

export const readSnapshotFile = (
  file: string
): Effect.Effect<SnapshotRequest, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { name, fields: snapshot, invalid } = yield* read(file);
    const { setup, setupTimeout, ...fields } = snapshot;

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
