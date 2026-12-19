import type { TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Clock, Effect, Option, Stream } from "effect";
import type { FileSystem } from "effect";

import type { Progress } from "../../runtime.ts";
import type { Archive } from "./transfer.ts";
import { cachedError, localError, localName, verify } from "./transfer.ts";

type Operation<A> = Effect.Effect<A, TransferFailed>;

interface Entry {
  readonly key: string;
  readonly bytes: number;
  readonly time: number;
}

export interface Materialized<S extends Archive> {
  readonly dir: string;
  readonly inventory: Operation<readonly Entry[]>;
  readonly bytes: (source: S) => number;
  readonly install: (source: S, path: string) => Operation<string>;
  readonly reuse: (source: S, progress: Progress) => Operation<string>;
  readonly remove: (key: string) => Operation<void>;
}

interface FileFormat {
  readonly suffix: string;
  readonly validate: (path: string) => Operation<void>;
}

export type Format<S extends Archive> = FileFormat | Materialized<S>;

export const files = (
  fs: FileSystem.FileSystem,
  dir: string,
  { suffix, validate }: FileFormat
): Materialized<Archive> => {
  const pathOf = (key: string) => `${dir}/${key}${suffix}`;

  const inventory = Effect.gen(function* () {
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const entries = [];

    for (const name of yield* fs.readDirectory(dir)) {
      const path = `${dir}/${name}`;
      const key = name.slice(0, -suffix.length);

      if (name.endsWith(`.partial${suffix}`)) {
        yield* fs.remove(path);
      } else if (name.endsWith(suffix) && /^[0-9a-f]{64}$/u.test(key)) {
        const info = yield* fs.stat(path);
        entries.push({
          key,
          bytes: Number(info.size),
          time: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
        });
      }
    }

    return entries;
  }).pipe(Effect.mapError(localError));

  return {
    dir,
    inventory,
    bytes: (source) => source.bytes,
    remove: (key) =>
      fs.remove(pathOf(key), { force: true }).pipe(Effect.mapError(localError)),
    install: Effect.fnUntraced(function* (source, tmp) {
      const path = pathOf(localName(source));
      yield* validate(tmp);
      yield* fs.rename(tmp, path).pipe(Effect.mapError(localError));

      return path;
    }),
    reuse: Effect.fnUntraced(function* (source, progress) {
      const path = pathOf(localName(source));
      yield* verify(
        source,
        fs.stream(path).pipe(Stream.mapError(cachedError)),
        progress
      );
      yield* validate(path);
      const now = (yield* Clock.currentTimeMillis) / 1000;
      yield* fs.utimes(path, now, now).pipe(Effect.mapError(localError));

      return path;
    }),
  };
};
