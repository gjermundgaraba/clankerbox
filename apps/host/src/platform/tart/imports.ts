import path from "node:path";

import type { Internal, TransferFailed } from "@gjermundgaraba/clankerbox-sdk";
import {
  Clock,
  Effect,
  Equal,
  FileSystem,
  Option,
  Schema,
  Semaphore,
} from "effect";
import type { Scope } from "effect";

import type { CannotStart, SharedCopies } from "../../runtime.ts";
import { inTime } from "../../runtime.ts";
import {
  bounded,
  cachedError,
  failure,
  hash,
  localName,
  localError,
} from "../archives/archives.ts";
import type { Archives, Materialized } from "../archives/archives.ts";
import type { cliIn, Ran } from "../process.ts";
import type { Home } from "./home.ts";
import * as Tvm from "./tvm.ts";
import type { Source } from "./tvm.ts";

export type Open = (
  local: Materialized<Source>
) => Effect.Effect<
  Archives<Source>,
  CannotStart | TransferFailed,
  FileSystem.FileSystem | Scope.Scope
>;

const readRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      bytes: Schema.Int.check(Schema.isGreaterThan(0)),
      seal: Tvm.checksum,
    })
  )
);

const record = (source: Source) =>
  JSON.stringify({
    bytes: source.descriptor.expanded,
    seal: hash(
      JSON.stringify([
        localName(source),
        source.bytes,
        source.sha256,
        source.compatibility,
      ])
    ),
  });

const isKey = Schema.is(Tvm.checksum);
const staging = /^[a-f0-9]{64}\.(?:partial|next|tvm)$/u;
const integrity = () => failure("integrity");
const access = () => failure("access");

export const make = Effect.fnUntraced(function* (
  open: Open,
  host: string,
  home: Home,
  release: string,
  run: Effect.Success<ReturnType<typeof cliIn>>["run"],
  call: (
    args: readonly string[],
    what: string,
    ok?: readonly number[]
  ) => Effect.Effect<Ran, Internal>,
  idle: (name: string) => Effect.Effect<void, Internal>
) {
  const fs = yield* FileSystem.FileSystem;
  const { source, supported } = yield* Tvm.compatibility(run, release);
  const dir = path.resolve(home.root, `.clankerbox-${host}`);
  const cache = `cbx-${host}-import-`;
  const check = `cbx-${host}-check-`;
  const ready = (key: string) => path.join(dir, `${key}.ready`);

  const unlink = (file: string) =>
    fs.remove(file, { force: true }).pipe(Effect.mapError(localError));

  const inactive = (name: string) =>
    idle(name).pipe(
      inTime("Tart process check"),
      Effect.mapError(() => failure("interrupted"))
    );

  const discard = Effect.fnUntraced(function* (vm: string) {
    yield* inactive(vm);

    const { exitCode } = yield* call(
      ["delete", vm],
      `delete ${vm}`,
      [0, 2]
    ).pipe(inTime("Tart import removal"), Effect.mapError(access));

    if (exitCode === 2) {
      yield* home.absent(home.runLock(vm)).pipe(Effect.mapError(access));

      yield* fs
        .remove(home.directory(vm), { recursive: true, force: true })
        .pipe(Effect.mapError(localError));
    }

    yield* home.absent(home.directory(vm)).pipe(Effect.mapError(access));
  });

  const remove = (key: string) =>
    Effect.andThen(discard(cache + key), unlink(ready(key)));

  const inventory = Effect.gen(function* () {
    yield* fs
      .makeDirectory(dir, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(localError));
    yield* inactive(`${dir}/`);

    const names = yield* fs.readDirectory(home.vms).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
      Effect.mapError(localError)
    );

    const idleEntries = [];

    const files = new Set(
      yield* fs.readDirectory(dir).pipe(Effect.mapError(localError))
    );

    for (const vm of names) {
      if (vm.startsWith(check) && isKey(vm.slice(check.length))) {
        yield* discard(vm);
      }

      const key = vm.slice(cache.length);

      if (!vm.startsWith(cache) || !isKey(key)) {
        continue;
      }

      const file = ready(key);

      const entry = yield* fs.readFileString(file).pipe(
        Effect.flatMap(readRecord),
        Effect.catchTag("SchemaError", () => Effect.undefined),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        Effect.mapError(localError)
      );

      if (entry === undefined) {
        yield* remove(key);
        continue;
      }

      const { mtime } = yield* fs.stat(file).pipe(Effect.mapError(localError));
      idleEntries.push({
        key,
        bytes: entry.bytes,
        time: Option.getOrUndefined(mtime)?.getTime() ?? 0,
      });
      files.delete(path.basename(file));
    }

    for (const file of files) {
      if (
        staging.test(file) ||
        (file.endsWith(".ready") && isKey(path.basename(file, ".ready")))
      ) {
        yield* unlink(path.join(dir, file));
      }
    }

    return idleEntries;
  });

  const inspect = (vm: string) =>
    Tvm.inspect(
      fs,
      home.directory(vm),
      call(["get", vm, "--format", "json"], `get ${vm}`).pipe(
        Effect.mapError(localError),
        Effect.map(({ stdout }) => stdout)
      ),
      release
    );

  const verify = Effect.fnUntraced(function* (
    vm: string,
    expected: Source["descriptor"]
  ) {
    const actual = yield* inspect(vm).pipe(
      Effect.mapError((error) => {
        if (error._tag === "PlatformError") {
          return cachedError(error);
        }

        return error.reason === "incompatible" ? integrity() : error;
      })
    );

    if (!Equal.equals(actual, expected)) {
      return yield* integrity();
    }

    return vm;
  });

  const transfer = (action: "export" | "import", from: string, to: string) =>
    call([action, from, to], action).pipe(Effect.mapError(localError));

  const install = Effect.fnUntraced(function* (copy: Source, file: string) {
    const key = localName(copy);
    const vm = cache + key;
    yield* transfer("import", file, vm);
    yield* verify(vm, copy.descriptor);
    const tmp = path.join(dir, `${key}.next`);
    yield* fs
      .writeFileString(tmp, record(copy), { mode: 0o600 })
      .pipe(
        Effect.andThen(fs.rename(tmp, ready(key))),
        Effect.mapError(localError)
      );

    return vm;
  });

  const reuse = Effect.fnUntraced(function* (copy: Source) {
    const key = localName(copy);
    const file = ready(key);

    if (
      (yield* fs.readFileString(file).pipe(Effect.mapError(cachedError))) !==
      record(copy)
    ) {
      return yield* integrity();
    }

    const vm = yield* verify(cache + key, copy.descriptor);
    const now = (yield* Clock.currentTimeMillis) / 1000;
    yield* fs.utimes(file, now, now).pipe(Effect.mapError(localError));

    return vm;
  });

  const storage = yield* open({
    dir,
    inventory,
    remove,
    reuse,
    install,
    bytes: ({ descriptor }) => descriptor.expanded,
  });

  const exporting = yield* Semaphore.make(1);

  const roundTrip = Effect.fnUntraced(function* (
    file: string,
    vm: string,
    descriptor: Source["descriptor"]
  ) {
    yield* storage.stage(descriptor.expanded);
    yield* transfer("import", file, vm);
    yield* verify(vm, descriptor);
    yield* discard(vm);
  }, Effect.scoped);

  const publish: SharedCopies["publish"] = Effect.fnUntraced(
    function* (machine, output, progress) {
      const descriptor = yield* inspect(machine.handle).pipe(
        Effect.catchTag("PlatformError", (error) =>
          Effect.fail(localError(error))
        ),
        bounded
      );

      yield* supported(descriptor.hardwareModel);

      const compatibility = yield* Tvm.encode(descriptor).pipe(
        Effect.mapError(integrity)
      );

      const key = localName(output);
      const vm = check + key;
      const file = path.join(dir, `${key}.tvm`);
      const measured = yield* storage.stage(descriptor.expanded);
      yield* fs
        .writeFileString(file, "", { flag: "wx", mode: 0o600 })
        .pipe(Effect.mapError(localError));
      yield* Effect.addFinalizer(() =>
        inactive(file).pipe(
          Effect.andThen(unlink(file)),
          Effect.ignore({ log: true })
        )
      );
      yield* transfer("export", machine.handle, file).pipe(bounded);
      const { size } = yield* fs.stat(file).pipe(Effect.mapError(localError));

      if (size === 0n) {
        return yield* integrity();
      }

      measured(Number(size));
      yield* roundTrip(file, vm, descriptor).pipe(
        bounded,
        Effect.onError(() => Effect.ignore(discard(vm), { log: true }))
      );
      const archive = yield* storage.publish(output, file, progress);

      return {
        ...archive,
        _tag: "verified",
        format: Tvm.format,
        compatibility,
      } as const;
    },
    Effect.scoped,
    Semaphore.withPermit(exporting)
  );

  return { storage, source, publish };
});
