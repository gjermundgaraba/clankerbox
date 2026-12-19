import {
  actionsByName,
  Snapshot,
  SnapshotOperation,
} from "@gjermundgaraba/clankerbox-sdk";
import type { DateTime } from "effect";
import { Effect, Schema } from "effect";
import { Argument, Command } from "effect/cli";

import {
  clientFlags,
  deleted,
  listCommand,
  mutationFlags,
  newId,
  printResource,
  requestFor,
  table,
  withClient,
} from "./command.ts";
import { envFlag, operationEnv } from "./environment.ts";
import { resourceColumns } from "./resources.ts";
import { readSnapshotFile } from "./snapshot-file.ts";

const snapshotName = Argument.String("name").pipe(
  Argument.withDescription("The snapshot name.")
);

const encodeSnapshot = Schema.encodeSync(Snapshot);
const encodeOperation = Schema.encodeSync(SnapshotOperation);

const snapshotRows = (snapshots: readonly Snapshot[], now: DateTime.Utc) => [
  ["NAME", ...resourceColumns.map(([label]) => label), "BUILDING"],
  ...snapshots.map(({ name, current, building }) => [
    name,
    ...resourceColumns.map(([, cell]) =>
      current === undefined ? "-" : cell(current, now)
    ),
    building ?? "-",
  ]),
];

export const createSnapshot = Command.make(
  "build",
  {
    ...mutationFlags,
    env: envFlag,
    file: Argument.String("file").pipe(
      Argument.withDescription(
        "A YAML file named for the snapshot, such as web.yaml. Set source (for example, {type: base, platform: linux, name: ubuntu} or {type: snapshot, name: web}), cpu, memoryMiB and diskGiB. Optional build and beforeSnapshot each name one script relative to the file, e.g. build: {script: ./install.sh, timeoutSeconds: 900}. Each timeout defaults to 600 seconds."
      )
    ),
  },
  (flags) =>
    printResource(flags, {
      call: (client) =>
        Effect.gen(function* () {
          const request = yield* readSnapshotFile(flags.file);

          const env = yield* operationEnv(flags.env);
          const requestId = yield* requestFor(flags);

          return yield* client.createSnapshot({
            ...request,
            ...env,
            requestId,
          });
        }),
      encode: encodeOperation,
      text: newId,
    })
).pipe(
  Command.withDescription(
    `${actionsByName.createSnapshot.description} Waits for publication unless --no-wait. Prints the operation ID for clankerbox operation follow.`
  )
);

export const listSnapshots = listCommand({
  name: "list",
  description: actionsByName.listSnapshots.description,
  key: "snapshots",
  read: (client) => client.listSnapshots(),
  encode: encodeSnapshot,
  rows: snapshotRows,
});

export const getSnapshot = Command.make(
  "get",
  { ...clientFlags, name: snapshotName },
  (flags) =>
    printResource(flags, {
      call: (client) => client.getSnapshot({ id: flags.name }),
      encode: encodeSnapshot,
      text: (answer, now) => table(snapshotRows([answer], now)),
    })
).pipe(Command.withDescription(actionsByName.getSnapshot.description));

export const deleteSnapshot = Command.make(
  "delete",
  { ...clientFlags, name: snapshotName },
  (flags) =>
    withClient(flags, (client) =>
      deleted(flags.json, flags.name, client.deleteSnapshot({ id: flags.name }))
    )
).pipe(
  Command.withDescription(
    `${actionsByName.deleteSnapshot.description} A snapshot that is already gone counts as deleted.`
  )
);

export const snapshot = Command.make("snapshot").pipe(
  Command.withDescription("Build, list, inspect and delete named snapshots."),
  Command.withSubcommands([
    createSnapshot,
    listSnapshots,
    getSnapshot,
    deleteSnapshot,
  ])
);
