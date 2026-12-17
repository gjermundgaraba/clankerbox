import { defaultSetupTimeoutSeconds } from "@clankerbox/host-contract";
import { Conflict } from "@gjermundgaraba/clankerbox-sdk";
import type {
  actionsByName,
  SnapshotOperation,
  SnapshotRequest,
  Setup,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";

import type { CopyRow } from "./copy-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import type { Receipt } from "./store.ts";

export type BuildRequest = typeof actionsByName.createSnapshot.input.Type;

export const originalRequest = (
  { name, source, setup, cpu, memoryMiB, diskGiB }: SnapshotRequest,
  digest: (input: string) => string
) =>
  digest(
    JSON.stringify([
      "request",
      name,
      source.type,
      source.name,
      source.type === "base" ? source.platform : null,
      cpu,
      memoryMiB,
      diskGiB,
      setup?.script,
      setup?.timeoutSeconds,
    ])
  );

export const effectiveBuild = (
  {
    source,
    platform,
    cpu,
    memoryMiB,
    diskGiB,
  }: Sizes & Pick<MachineRow, "source" | "platform">,
  setup: Setup | undefined,
  authorizedKeys: string,
  digest: (input: string) => string
) =>
  digest(
    JSON.stringify([
      "build",
      source.type,
      platform,
      source.type === "base" ? source.binding : source.copy,
      cpu,
      memoryMiB,
      diskGiB,
      setup?.script,
      setup === undefined
        ? null
        : (setup.timeoutSeconds ?? defaultSetupTimeoutSeconds),
      authorizedKeys,
    ])
  );

export const previous = <A extends Receipt["operation"]>(
  receipt: Receipt | undefined,
  {
    requestId,
    original,
  }: Pick<BuildRequest, "requestId"> & { readonly original: string },
  isKind: (operation: Receipt["operation"]) => operation is A
) => {
  if (receipt === undefined) {
    return;
  }

  return receipt.original === original && isKind(receipt.operation)
    ? receipt.operation
    : new Conflict({
        id: requestId,
        message: `request ${requestId} was accepted with different input; look it up or use a fresh ID`,
      });
};

export const isBuild = (op: Receipt["operation"]): op is SnapshotOperation =>
  "step" in op;

export const buildStep = (
  step: SnapshotOperation["step"],
  builder: MachineRow | undefined,
  output: CopyRow | undefined
): SnapshotOperation["step"] => {
  if (output !== undefined) {
    return output.state === "ready" ? "publish" : "save";
  }

  return builder?.desired === "stopped" || builder?.prepared === true
    ? "stop"
    : step;
};
