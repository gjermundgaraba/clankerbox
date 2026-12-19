import {
  describeFileError,
  describeIssues,
  Invalid,
  Name,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Path, Schema } from "effect";
import { Yaml } from "effect/encoding";

const decodeName = Schema.decodeUnknownEffect(Name);
const extensions = new Set([".yaml", ".yml"]);

export const namedFile = <A>(
  kind: "snapshot" | "hook set",
  schema: Schema.Decoder<A>
) => {
  const decode = Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
    errors: "all",
  });

  return Effect.fnUntraced(function* (input: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.resolve(input);

    const invalid = (message: string) =>
      new Invalid({ message: `${kind} file ${file}: ${message}`, file });

    const extension = path.extname(file);

    if (!extensions.has(extension)) {
      return yield* invalid(`a ${kind} file's name ends .yaml or .yml`);
    }

    const name = yield* decodeName(path.basename(file, extension)).pipe(
      Effect.mapError((error) =>
        invalid(`its stem names the ${kind}: ${describeIssues(error)}`)
      )
    );

    const bytes = yield* fs
      .readFile(file)
      .pipe(Effect.mapError((error) => invalid(describeFileError(error))));

    const text = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: kind === "hook set" }).decode(bytes),
      catch: () => invalid("invalid UTF-8"),
    });

    const parsed = yield* Effect.fromResult(Yaml.parse(text)).pipe(
      Effect.mapError(({ message }) =>
        invalid(kind === "snapshot" ? message : "invalid YAML")
      )
    );

    const fields = yield* decode(parsed).pipe(
      Effect.mapError((error) => invalid(describeIssues(error)))
    );

    return { name, fields, invalid };
  });
};
