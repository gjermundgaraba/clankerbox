import type { CopyRef, MachineRef, Ref, Step } from "@clankerbox/host-contract";
import type {
  Internal,
  Setup,
  SshEndpoint,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";

import type { CopyRow } from "./copy-chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { Unsendable } from "./operations.ts";
import type { OperationOn, Source, Interface as Store } from "./store.ts";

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
  ramMib: row.ramMib,
  diskGib: row.diskGib,
  ...(row.endpoint === undefined ? {} : { port: row.endpoint.port }),
});

const copyRefOf = (record: CopyRow): CopyRef => ({
  ...identityOf(record),
  cpu: record.cpu,
  ramMib: record.ramMib,
  diskGib: record.diskGib,
});

export const hasEndpoint = (
  row: MachineRow
): row is MachineRow & { readonly endpoint: SshEndpoint } =>
  row.endpoint !== undefined;

export const mayHoldVm = (row: MachineRow): boolean =>
  machineChart.stageOf(row.state) !== "undone";

const keptBy = (store: Store, builder: MachineRow) =>
  Effect.map(store.copies, (rows) =>
    rows.flatMap((row) =>
      row.builderInstance === builder.instance && row.handle !== undefined
        ? [row.handle]
        : []
    )
  );

const others = (store: Store, found: MachineRow) =>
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
  readonly kind: "build";
  readonly setup: Setup;
}

export type Origin = Exclude<Source, { readonly kind: "build" }> | Build;

const fromSource = (
  store: Store,
  found: MachineRow,
  build: Build | undefined,
  authorizedKeys: string
) =>
  Effect.gen(function* () {
    const { source } = found;

    switch (source.kind) {
      case "base": {
        return { source: { _tag: "base", base: found.base } } as const;
      }

      case "build": {
        if (build === undefined) {
          return yield* new Unsendable({
            why: "its setup left with a restart of the control plane",
          });
        }

        return {
          source: { _tag: "base", base: found.base, setup: build.setup },
          authorizedKeys,
        } as const;
      }

      case "copy": {
        const from = yield* store.findCopy(source.name);

        return Option.isSome(from)
          ? ({
              source: {
                _tag: "copy",
                copy: copyRefOf(from.value),
              },
              authorizedKeys,
            } as const)
          : yield* new Unsendable({
              why: `its copy ${source.name} went`,
            });
      }
    }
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

    const building = found.source.kind === "build";

    const hook = building
      ? {}
      : { hook: { timeoutSeconds: hookTimeoutSeconds } };

    switch (op.kind) {
      case "remove": {
        return {
          _tag: "remove",
          machine: identityOf(found),
          ...(building ? { keep: yield* keptBy(store, found) } : {}),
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

        if (
          Option.isNone(builder) ||
          builder.value.instance !== record.builderInstance ||
          builder.value.source.kind !== "build"
        ) {
          return yield* new Unsendable({
            why: `its builder ${record.machine} went`,
          });
        }

        return {
          _tag: "publish",
          copy: copyRefOf(record),
          machine: refOf(builder.value),
        };
      }
    }
  });
