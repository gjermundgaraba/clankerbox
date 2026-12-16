import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Brand, DateTime } from "effect";

import type { FreshBoot } from "../src/hosts.ts";
import type { CopyFacts, Facts, OperationOn } from "../src/store.ts";
import { standard } from "./resources.ts";

export const freshBoot = Brand.nominal<FreshBoot>();

export const failure = new Internal({ message: "krun busy" });

export const when = DateTime.makeUnsafe(7);

export const facts = (fields?: Partial<Facts>): Facts => ({
  name: "dev",
  instance: "1",
  createdAt: DateTime.makeUnsafe(0),
  runtime: presets.smolvm.traits.runtime,
  origin: { type: "base", name: "ubuntu" },
  platform: "linux",
  cpu: 1,
  memoryMiB: 1024,
  diskGiB: 10,
  host: "linux",
  handle: undefined,
  endpoint: undefined,
  desired: "running",
  prepared: false,
  error: undefined,
  resize: undefined,
  source: { kind: "base", binding: "digest" },
  owner: undefined,
  hostKey: undefined,
  undoneAt: undefined,
  labels: undefined,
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
  builderInstance: "builder-1",
  ...fields,
});
