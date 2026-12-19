import type {
  CopyDestination,
  CopyRef,
  MachineRef,
  Step,
} from "@clankerbox/host-contract";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";

import { effectiveBuild } from "./builds.ts";
import type { CopyRow } from "./copy-chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { Unsendable } from "./operations.ts";
import type { OperationOn, Peer, Interface as Store } from "./store.ts";

export const identityOf = ({ name, instance, handle }: Peer) => ({
  name,
  instance,
  ...(handle === undefined ? {} : { handle }),
});

const destinationOf = ({
  name,
  instance,
  handle,
}: CopyRow): CopyDestination => {
  if (handle === undefined) {
    return { name, instance };
  }

  return handle._tag === "local"
    ? { name, instance, handle: handle.value }
    : { name, instance, storage: handle };
};

export const refOf = (row: Peer): MachineRef => ({
  ...identityOf(row),
  cpu: row.cpu,
  memoryMiB: row.memoryMiB,
  diskGiB: row.diskGiB,
});

export const copyRefOf = (record: CopyRow): CopyRef => ({
  ...destinationOf(record),
  cpu: record.cpu,
  memoryMiB: record.memoryMiB,
  diskGiB: record.diskGiB,
});

export const mayHoldVm = (row: Peer): boolean =>
  machineChart.stageOf(row.state) !== "undone";

export const charged = (row: Peer): MachineRef => ({
  ...refOf(row),
  memoryMiB: row.reservedMiB ?? row.memoryMiB,
});

export const others = (
  store: Store,
  found: Pick<MachineRow, "name" | "host">
) =>
  Effect.map(store.peers(found.host, found.name), (rows) =>
    rows.filter(mayHoldVm).map(charged)
  );

const fromSource = (store: Store, found: MachineRow) =>
  Effect.gen(function* () {
    const { source } = found;

    if (source.type === "base") {
      return {
        _tag: "base",
        base: source.name,
        binding: source.binding,
      } as const;
    }

    const from = yield* store.findCopy(source.copy);

    if (Option.isNone(from) || from.value.state !== "ready") {
      return yield* new Unsendable({
        why: "its source snapshot is unavailable",
      });
    }

    return { _tag: "copy", copy: copyRefOf(from.value) } as const;
  });

export const machineStep = (
  store: Store,
  found: MachineRow,
  op: OperationOn<"machine">
): Effect.Effect<Step, Internal | Unsendable> =>
  Effect.gen(function* () {
    const ref = refOf(found);

    if (op.kind === "startup") {
      const hook = found.startup?.remaining[0];

      if (hook === undefined) {
        return yield* new Internal({
          message: `no startup hook due for ${found.name}`,
        });
      }

      return {
        _tag: "startup",
        machine: ref,
        hook,
        command: yield* store.startupCommand(op, hook),
      };
    }

    const selected =
      found.hooks === undefined || op.kind === "make" || op.kind === "start"
        ? undefined
        : yield* store.leaveHook(op);

    const hook = selected === undefined ? {} : { hook: selected };

    switch (op.kind) {
      case "remove": {
        return {
          _tag: "remove",
          machine: identityOf(found),
          ...hook,
        };
      }

      case "make": {
        const source = yield* fromSource(store, found);
        const machines = yield* others(store, found);
        const builder = store.placement(found.name)?.builder;

        if (found.owner !== undefined && builder === undefined) {
          const empty = effectiveBuild(found, {}, store.fingerprint);

          if (!(yield* store.matchesBuild(found.owner, empty))) {
            return yield* new Unsendable({
              why: "its original builder inputs are no longer available",
            });
          }
        }

        return {
          _tag: "make",
          machine: ref,
          source,
          ...(found.owner === undefined ? {} : { builder: builder ?? {} }),
          machines,
        };
      }

      case "start": {
        return {
          _tag: "start",
          wake: found.booting,
          machine: ref,
          machines: yield* others(store, found),
        };
      }

      case "stop": {
        return {
          _tag: op.kind,
          machine: ref,
          ...hook,
        };
      }

      case "resize": {
        return { _tag: "resize", machine: ref, to: op.to, ...hook };
      }
    }
  });

export const copyStep = (
  store: Store,
  record: CopyRow,
  op: OperationOn<"copy">
): Effect.Effect<Step, Internal | Unsendable> =>
  Effect.gen(function* () {
    switch (op.kind) {
      case "deleteCopy": {
        return { _tag: "deleteCopy", copy: destinationOf(record) };
      }

      case "publish": {
        const builder = yield* store.findMachine(record.machine);
        const job = yield* store.findSnapshotOperation(record.build);

        if (
          Option.isNone(job) ||
          job.value.operation.status !== "building" ||
          Option.isNone(builder) ||
          builder.value.owner !== record.build
        ) {
          return yield* new Unsendable({
            why: `its builder ${record.machine} went`,
          });
        }

        return {
          _tag: "publish",
          copy: destinationOf(record),
          machine: refOf(builder.value),
        };
      }
    }
  });
