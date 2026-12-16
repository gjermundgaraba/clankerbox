import { formatGib, formatMib } from "@gjermundgaraba/clankerbox-sdk";
import type { SnapshotInfo } from "@gjermundgaraba/clankerbox-sdk";
import type { DateTime } from "effect";

import { age } from "./units.ts";

export type Columns<A> = ReadonlyArray<
  readonly [label: string, cell: (value: A, now: DateTime.Utc) => string]
>;

export const resourceColumns: Columns<SnapshotInfo> = [
  ["PLATFORM", ({ platform }) => platform],
  ["ORIGIN", ({ origin }) => `${origin.type}:${origin.name}`],
  ["CPU", ({ cpu }) => String(cpu)],
  ["RAM", ({ memoryMiB }) => formatMib(memoryMiB)],
  ["DISK", ({ diskGiB }) => formatGib(diskGiB)],
  ["AGE", ({ createdAt }, now) => age(createdAt, now)],
];
