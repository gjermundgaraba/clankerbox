import {
  Platform,
  Sizes,
  formatCpu,
  formatGib,
  formatMib,
  RuntimeName,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Schema } from "effect";

export const RuntimeTraits = Schema.Struct({
  runtime: RuntimeName,
  platform: Platform,
}).annotate({ identifier: "RuntimeTraits" });

export type RuntimeTraits = typeof RuntimeTraits.Type;

export const sameSizes = Schema.toEquivalence(Sizes);

export const formatSizes = ({ cpu, memoryMiB, diskGiB }: Sizes): string =>
  `${formatCpu(cpu)}, ${formatMib(memoryMiB)} of RAM and ${formatGib(diskGiB)} of disk`;

export const cloneRefusal = (
  copy: Sizes | undefined,
  machine: Sizes,
  snapshot = "this snapshot"
): Unsizable | undefined =>
  copy !== undefined &&
  (machine.memoryMiB < copy.memoryMiB || machine.diskGiB < copy.diskGiB)
    ? new Unsizable({
        message: `${snapshot} needs at least ${copy.memoryMiB} MiB of RAM and ${copy.diskGiB} GiB of disk`,
      })
    : undefined;

export const sizeRefusal = (
  traits: RuntimeTraits,
  name: string,
  from: Sizes,
  to: Sizes
): Unsizable | undefined =>
  to.cpu >= from.cpu &&
  to.memoryMiB >= from.memoryMiB &&
  to.diskGiB >= from.diskGiB
    ? undefined
    : new Unsizable({
        message: `machine ${name} on ${traits.runtime} takes at least ${formatSizes(from)}, not ${formatSizes(to)}`,
      });

export const idLength = 32;

const idPattern = new RegExp(`^[0-9a-f]{${idLength}}$`, "u");

export const newId = (): string =>
  Array.from(
    globalThis.crypto.getRandomValues(new Uint8Array(idLength / 2)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

export const isId = (text: string): boolean => idPattern.test(text);
