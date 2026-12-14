import {
  classOf,
  formatCpu,
  formatGib,
  formatMib,
  RuntimeName,
  SizeClass,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Sizes } from "@gjermundgaraba/clankerbox-sdk";
import { Schema } from "effect";

export const RuntimeTraits = Schema.Struct({
  runtime: RuntimeName,
  sizes: Schema.Array(SizeClass),
}).annotate({ identifier: "RuntimeTraits" });

export type RuntimeTraits = typeof RuntimeTraits.Type;

export const formatSizes = ({ cpu, ramMib, diskGib }: Sizes): string =>
  `${formatCpu(cpu)}, ${formatMib(ramMib)} of RAM and ${formatGib(diskGib)} of disk`;

export const offered = ({ sizes }: RuntimeTraits): string =>
  sizes.length === 0 ? "no size class" : `the size classes ${sizes.join(", ")}`;

export const sizeRefusal = (
  traits: RuntimeTraits,
  name: string,
  from: Sizes,
  to: Sizes
): Unsizable | undefined => {
  const size = classOf(to);

  if (size === undefined || !traits.sizes.includes(size)) {
    return new Unsizable({
      message: `machine ${name}'s host offers ${offered(traits)}, and it was asked ${size ?? formatSizes(to)}`,
    });
  }

  return to.ramMib >= from.ramMib && to.diskGib >= from.diskGib
    ? undefined
    : new Unsizable({
        message: `machine ${name} takes at least ${formatMib(from.ramMib)} of RAM and ${formatGib(from.diskGib)} of disk, and size class ${size} gives ${formatMib(to.ramMib)} and ${formatGib(to.diskGib)}`,
      });
};

export const idLength = 32;

const idPattern = new RegExp(`^[0-9a-f]{${idLength}}$`, "u");

export const newId = (): string =>
  Array.from(
    globalThis.crypto.getRandomValues(new Uint8Array(idLength / 2)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

export const isId = (text: string): boolean => idPattern.test(text);
