import { defaultBuildTimeoutSeconds } from "@clankerbox/host-contract";
import { Conflict } from "@gjermundgaraba/clankerbox-sdk";
import type {
  actionsByName,
  SnapshotOperation,
  SnapshotRequest,
  Builder,
  BuildScript,
  Sizes,
} from "@gjermundgaraba/clankerbox-sdk";

import type { CopyRow } from "./copy-chart.ts";
import type { MachineRow } from "./machine-chart.ts";
import type { Receipt } from "./store.ts";

export type BuildRequest = typeof actionsByName.createSnapshot.input.Type;

export const sortedPairs = (values: Readonly<Record<string, string>>) =>
  Object.keys(values)
    .toSorted()
    .map((key) => [key, values[key]]);

const scriptSlot = (script: BuildScript | undefined, timeout?: number) =>
  script === undefined
    ? null
    : [script.script, script.timeoutSeconds ?? timeout];

const inputs = ({ build, beforeSnapshot, env }: Builder, timeout?: number) => [
  scriptSlot(build, timeout),
  scriptSlot(beforeSnapshot, timeout),
  sortedPairs(env ?? {}),
];

export const originalRequest = (
  { name, source, cpu, memoryMiB, diskGiB, ...builder }: SnapshotRequest,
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
      ...inputs(builder),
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
  builder: Builder,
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
      ...inputs(builder, defaultBuildTimeoutSeconds),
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
        message: `request ${requestId} is already bound to different input; look it up or use a fresh ID`,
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
