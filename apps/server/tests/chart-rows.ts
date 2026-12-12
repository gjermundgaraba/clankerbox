import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import { Internal, sizeClasses } from "@gjermundgaraba/clankerbox-sdk";
import { Brand, DateTime } from "effect";

import type { FreshBoot } from "../src/hosts.ts";
import type { CheckpointFacts, Facts, OperationOn } from "../src/store.ts";

export const freshBoot = Brand.nominal<FreshBoot>();

export const failure = new Internal({ message: "krun busy" });

export const when = DateTime.makeUnsafe(7);

export const facts = (fields?: Partial<Facts>): Facts => ({
  name: "dev",
  instance: "1",
  createdAt: DateTime.makeUnsafe(0),
  runtime: presets.smolvm.traits.runtime,
  base: "ubuntu",
  cpu: 1,
  ramMib: 1024,
  diskGib: 10,
  host: "linux",
  handle: undefined,
  endpoint: undefined,
  desired: "running",
  prepared: false,
  error: undefined,
  resize: undefined,
  tailnet: false,
  source: { kind: "base" },
  hostKey: undefined,
  pin: "pin",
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
    ? { ...machine, kind, to: sizeClasses.small }
    : { ...machine, kind };
};

export const checkpointFlight = (
  kind: OperationOn<"checkpoint">["kind"],
  fields?: Partial<OperationOn<"checkpoint">>
): OperationOn<"checkpoint"> => ({
  ...operation,
  kind,
  resource: "checkpoint",
  name: "snap",
  ...fields,
});

export const checkpointFacts = (
  fields?: Partial<CheckpointFacts>
): CheckpointFacts => ({
  name: "snap",
  instance: "1",
  createdAt: DateTime.makeUnsafe(0),
  machine: "dev",
  host: "linux",
  runtime: presets.smolvm.traits.runtime,
  pin: "pin",
  handle: undefined,
  base: "ubuntu",
  cpu: 1,
  ramMib: 1024,
  diskGib: 10,
  error: undefined,
  failedAt: undefined,
  labels: undefined,
  expiresAt: undefined,
  build: undefined,
  tailnet: false,
  ...fields,
});
