import { constants, promises as fs } from "node:fs";

import { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { privateDirectory } from "@gjermundgaraba/clankerbox-sdk/node";
import { Effect } from "effect";

const io = <A>(file: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new Invalid({ file, message: `private file ${file}: ${String(cause)}` }),
  });

const location = (directory: string, name: string) =>
  Effect.try({
    try: () => `${privateDirectory(directory)}/${name}`,
    catch: (cause) => new Invalid({ file: directory, message: String(cause) }),
  });

const load = (
  file: string,
  retry = true
): Effect.Effect<string | undefined, Invalid> =>
  io(file, async () => {
    const handle = await fs
      .open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      )
      .catch((error: unknown) => {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
        ) {
          throw error;
        }

        return undefined;
      });

    if (handle === undefined) {
      return undefined;
    }

    try {
      const stat = await handle.stat();

      if (stat.nlink === 0 && retry) {
        return null;
      }

      if (
        !stat.isFile() ||
        stat.uid !== process.geteuid?.() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o7777) !== 0o600
      ) {
        throw new Error(
          "expected a regular file owned by this account, mode 0600, with no other links"
        );
      }

      return new TextDecoder("utf-8", { fatal: true }).decode(
        await handle.readFile()
      );
    } finally {
      await handle.close();
    }
  }).pipe(
    Effect.filterOrElse(
      (value) => value !== null,
      () => load(file, false)
    )
  );

export const readPrivate = (directory: string, name: string) =>
  Effect.flatMap(location(directory, name), load);

export const editPrivate = <A>(
  directory: string,
  name: string,
  edit: (
    current: string | undefined
  ) => Effect.Effect<{ readonly value: A; readonly write?: string }, Invalid>
) =>
  Effect.gen(function* () {
    const file = yield* location(directory, name);
    const next = `${file}.new`;

    const staged = yield* io(
      next,
      async () => await fs.open(next, "wx", 0o600)
    );

    let published = false;

    return yield* Effect.gen(function* () {
      const { value, write } = yield* edit(yield* load(file));

      if (write !== undefined) {
        yield* io(file, async () => {
          await staged.writeFile(write);
          await staged.sync();
          await fs.rename(next, file);
          published = true;

          const dir = await fs.open(
            directory,
            constants.O_RDONLY | constants.O_DIRECTORY
          );

          try {
            await dir.sync();
          } finally {
            await dir.close();
          }
        });
      }

      return value;
    }).pipe(
      Effect.ensuring(
        Effect.orDie(
          io(next, async () => {
            await staged.close();

            if (!published) {
              await fs.unlink(next);
            }
          })
        )
      )
    );
  }).pipe(Effect.uninterruptible);
