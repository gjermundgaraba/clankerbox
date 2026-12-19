import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Brand, DateTime } from "effect";

import type { CopyRow } from "../src/copy-chart.ts";
import type { FreshBoot } from "../src/hosts.ts";
import type { MachineRow } from "../src/machine-chart.ts";
import type { CopyFacts, Facts, OperationOn } from "../src/store.ts";
import { standard } from "./resources.ts";

export const leafOf = (next: MachineRow | CopyRow | "removed") =>
  next === "removed" ? "removed" : next.state;

export const freshBoot = Brand.nominal<FreshBoot>();

export const failure = new Internal({ message: "krun busy" });

export const when = DateTime.makeUnsafe(7);

export const facts = (fields?: Partial<Facts>): Facts => ({
  name: "dev",
  instance: "1",
  createdAt: DateTime.makeUnsafe(0),
  runtime: presets.smolvm.traits.runtime,
  platform: "linux",
  cpu: 1,
  memoryMiB: 1024,
  diskGiB: 10,
  host: "linux",
  handle: undefined,
  desired: "running",
  prepared: false,
  error: undefined,
  resize: undefined,
  reservedMiB: undefined,
  source: { type: "base", name: "ubuntu", binding: "digest" },
  owner: undefined,
  undoneAt: undefined,
  labels: undefined,
  hooks: undefined,
  startup: undefined,
  revision: 0,
  boots: 0,
  booting: false,
  unasked: undefined,
  ...fields,
});

const operation = {
  id: "op",
  host: "linux",
  boot: "boot",
  sequence: 1,
  leases: [],
};

export const flight = (
  kind: OperationOn<"machine">["kind"]
): OperationOn<"machine"> => {
  const machine = { ...operation, resource: "machine", name: "dev" } as const;

  return kind === "resize"
    ? { ...machine, kind, to: standard }
    : { ...machine, kind };
};

export const copyFlight = (
  kind: OperationOn<"copy">["kind"],
  fields?: Partial<OperationOn<"copy">>
): OperationOn<"copy"> => ({
  ...operation,
  kind,
  resource: "copy",
  name: "snap",
  ...fields,
});

export const copyFacts = (fields?: Partial<CopyFacts>): CopyFacts => ({
  name: "snap",
  instance: "1",
  createdAt: DateTime.makeUnsafe(0),
  machine: "dev",
  host: "linux",
  handle: undefined,
  origin: { type: "base", name: "ubuntu" },
  platform: "linux",
  cpu: 1,
  memoryMiB: 1024,
  diskGiB: 10,
  error: undefined,
  build: "web",
  ...fields,
});
