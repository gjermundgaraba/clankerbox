import type {
  CheckpointRef,
  MachineRef,
  Ref,
  Step,
} from "@clankerbox/host-contract";
import type { Internal, Setup } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";
import type { Redacted } from "effect";

import type { CheckpointRow } from "./checkpoint-chart.ts";
import { machineChart } from "./machine-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import { Unsendable } from "./operations.ts";
import type {
  Endpoint,
  OperationOn,
  Source,
  Interface as Store,
} from "./store.ts";

export const identityOf = ({
  name,
  instance,
  handle,
}: MachineRow | CheckpointRow): Ref => ({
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

const checkpointRefOf = (record: CheckpointRow): CheckpointRef => ({
  ...identityOf(record),
  cpu: record.cpu,
  ramMib: record.ramMib,
  diskGib: record.diskGib,
});

export const hasEndpoint = (
  row: MachineRow
): row is MachineRow & { readonly endpoint: Endpoint } =>
  row.endpoint !== undefined;

export const mayHoldVm = (row: MachineRow): boolean =>
  hasEndpoint(row) && machineChart.stageOf(row.state) !== "undone";

export const keptOn = (store: Store, host: string) =>
  Effect.map(store.checkpoints, (rows) =>
    rows.flatMap((row) =>
      row.host === host && row.handle !== undefined ? [row.handle] : []
    )
  );

const pinned = (pin: string | undefined) => (pin === undefined ? {} : { pin });

const copyOf = (found: Option.Option<MachineRow>) =>
  Option.getOrUndefined(
    Option.map(Option.filter(found, hasEndpoint), (from) => ({
      machine: refOf(from),
      ...pinned(from.pin),
    }))
  );

const others = (store: Store, found: MachineRow) =>
  Effect.map(store.machines, (rows) => {
    const onHost = rows.filter(
      (row): row is MachineRow & { readonly endpoint: Endpoint } =>
        row.host === found.host && row.name !== found.name && hasEndpoint(row)
    );

    return {
      machines: onHost.filter(mayHoldVm).map(refOf),
      taken: onHost.map(({ endpoint }) => endpoint.port),
    };
  });

export interface Build {
  readonly kind: "build";
  readonly setup: Setup;
}

export type Origin = Exclude<Source, { readonly kind: "build" }> | Build;

const hostnameOf = ({ name }: MachineRow) => `cbx-${name}`;

const fromSource = (
  store: Store,
  found: MachineRow,
  build: Build | undefined,
  authorizedKeys: string,
  mintBuild: Joining["mintBuild"]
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
          ...(found.tailnet
            ? { join: { hostname: hostnameOf(found), key: yield* mintBuild } }
            : {}),
        } as const;
      }

      case "machine": {
        const from = copyOf(yield* store.findMachine(source.name));

        return from === undefined
          ? yield* new Unsendable({ why: `its source ${source.name} went` })
          : ({ source: { _tag: "machine", ...from } } as const);
      }

      case "checkpoint": {
        const from = yield* store.findCheckpoint(source.name);

        return Option.isSome(from)
          ? ({
              source: {
                _tag: "checkpoint",
                checkpoint: checkpointRefOf(from.value),
                ...pinned(from.value.pin),
              },
              ...(source.template === undefined ? {} : { authorizedKeys }),
            } as const)
          : yield* new Unsendable({
              why: `its checkpoint ${source.name} went`,
            });
      }
    }
  });

export interface Joining {
  readonly mint: Effect.Effect<Redacted.Redacted, Unsendable>;
  readonly mintBuild: Effect.Effect<Redacted.Redacted, Unsendable>;
  readonly keyed: boolean;
}

export const machineStep = (
  store: Store,
  found: MachineRow,
  op: OperationOn<"machine">,
  build: Build | undefined,
  authorizedKeys: string,
  joining: Joining,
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
          keep: yield* keptOn(store, found.host),
          ...hook,
        };
      }

      case "make": {
        return {
          _tag: "make",
          machine: ref,
          ...(yield* fromSource(
            store,
            found,
            build,
            authorizedKeys,
            joining.mintBuild
          )),
          ...(found.tailnet ? { tailnet: true } : {}),
          taken,
          machines,
        };
      }

      case "start": {
        return {
          _tag: "start",
          machine: ref,
          keep: yield* keptOn(store, found.host),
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
        return op.to === undefined
          ? yield* new Unsendable({ why: "it records no sizes" })
          : { _tag: "resize", machine: ref, to: op.to, ...hook };
      }

      case "join": {
        return {
          _tag: "join",
          machine: ref,
          hostname: hostnameOf(found),
          ...(joining.keyed ? { key: yield* joining.mint } : {}),
        };
      }
    }
  });

export const checkpointStep = (
  store: Store,
  record: CheckpointRow,
  op: OperationOn<"checkpoint">
): Effect.Effect<Step, Internal | Unsendable> =>
  Effect.gen(function* () {
    switch (op.kind) {
      case "deleteCheckpoint": {
        return { _tag: "deleteCheckpoint", checkpoint: identityOf(record) };
      }

      case "capture": {
        const from = copyOf(yield* store.findMachine(record.machine));

        return from === undefined
          ? yield* new Unsendable({ why: `its machine ${record.machine} went` })
          : { _tag: "capture", checkpoint: checkpointRefOf(record), ...from };
      }
    }
  });
