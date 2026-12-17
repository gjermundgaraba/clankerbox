import type { CopyRef, MachineRef, Ref, Step } from "@clankerbox/host-contract";
import type {
  Internal,
  Setup,
  SshEndpoint,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";

import { effectiveBuild } from "./builds.ts";
import type { CopyRow } from "./copy-chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { Unsendable } from "./operations.ts";
import type { OperationOn, Interface as Store } from "./store.ts";

export const identityOf = ({
  name,
  instance,
  handle,
}: MachineRow | CopyRow): Ref => ({
  name,
  instance,
  ...(handle === undefined ? {} : { handle }),
});

export const refOf = (row: MachineRow): MachineRef => ({
  ...identityOf(row),
  cpu: row.cpu,
  memoryMiB: row.memoryMiB,
  diskGiB: row.diskGiB,
  ...(row.endpoint === undefined ? {} : { port: row.endpoint.port }),
});

export const copyRefOf = (record: CopyRow): CopyRef => ({
  ...identityOf(record),
  cpu: record.cpu,
  memoryMiB: record.memoryMiB,
  diskGiB: record.diskGiB,
});

export const hasEndpoint = (
  row: MachineRow
): row is MachineRow & { readonly endpoint: SshEndpoint } =>
  row.endpoint !== undefined;

export const mayHoldVm = (row: MachineRow): boolean =>
  machineChart.stageOf(row.state) !== "undone";

export const others = (store: Store, found: MachineRow) =>
  Effect.map(store.machines, (rows) => {
    const onHost = rows.filter(
      (row) => row.host === found.host && row.name !== found.name
    );

    return {
      machines: onHost.filter(mayHoldVm).map(refOf),
      taken: onHost.filter(hasEndpoint).map(({ endpoint }) => endpoint.port),
    };
  });

export interface Build {
  readonly setup?: Setup;
}

const fromSource = (
  store: Store,
  found: MachineRow,
  build: Build | undefined,
  authorizedKeys: string
) =>
  Effect.gen(function* () {
    if (found.owner !== undefined && build === undefined) {
      const empty = effectiveBuild(
        found,
        undefined,
        authorizedKeys,
        store.fingerprint
      );

      if (!(yield* store.matchesBuild(found.owner, empty))) {
        return yield* new Unsendable({
          why: "its original builder inputs are no longer available",
        });
      }
    }

    const { source } = found;

    const access = {
      authorizedKeys,
      ...(found.owner === undefined ? {} : { builder: build ?? {} }),
    };

    if (source.type === "base") {
      return {
        ...access,
        source: { _tag: "base", base: source.name, binding: source.binding },
      } as const;
    }

    const from = yield* store.findCopy(source.copy);

    if (Option.isNone(from) || from.value.state !== "ready") {
      return yield* new Unsendable({
        why: "its source snapshot is unavailable",
      });
    }

    return {
      ...access,
      source: { _tag: "copy", copy: copyRefOf(from.value) },
    } as const;
  });

export const machineStep = (
  store: Store,
  found: MachineRow,
  op: OperationOn<"machine">,
  build: Build | undefined,
  authorizedKeys: string,
  hookTimeoutSeconds: number
): Effect.Effect<Step, Internal | Unsendable> =>
  Effect.gen(function* () {
    const ref = refOf(found);
    const { machines, taken } = yield* others(store, found);

    const building = found.owner !== undefined;

    const hook = building
      ? {}
      : { hook: { timeoutSeconds: hookTimeoutSeconds } };

    switch (op.kind) {
      case "remove": {
        return {
          _tag: "remove",
          machine: identityOf(found),
          ...hook,
        };
      }

      case "make": {
        return {
          _tag: "make",
          machine: ref,
          ...(yield* fromSource(store, found, build, authorizedKeys)),
          taken,
          machines,
        };
      }

      case "start": {
        return {
          _tag: "start",
          machine: ref,
          machines,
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
        return { _tag: "deleteCopy", copy: identityOf(record) };
      }

      case "publish": {
        const builder = yield* store.findMachine(record.machine);
        const job = yield* store.findSnapshotOperation(record.build);

        if (
          Option.isNone(job) ||
          job.value.status !== "building" ||
          Option.isNone(builder) ||
          builder.value.owner !== record.build
        ) {
          return yield* new Unsendable({
            why: `its builder ${record.machine} went`,
          });
        }

        return {
          _tag: "publish",
          copy: identityOf(record),
          machine: refOf(builder.value),
        };
      }
    }
  });
