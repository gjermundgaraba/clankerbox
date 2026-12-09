import {
  classOf,
  formatCpu,
  formatGib,
  formatMib,
  PinMismatch,
  RuntimeName,
  Size,
  SizeClass,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Machine, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import { Schema } from "effect";

export const RuntimeTraits = Schema.Struct({
  runtime: RuntimeName,
  sizes: Schema.Array(SizeClass),
}).annotate({ identifier: "RuntimeTraits" });

export type RuntimeTraits = typeof RuntimeTraits.Type;

export const Sizing = Schema.Struct({
  cpu: Schema.optional(Size),
  ramMib: Schema.optional(Size),
  diskGib: Schema.optional(Size),
});

export type Sizing = typeof Sizing.Type;

export const sizedBy = (from: Sizes, sizing: Sizing | undefined): Sizes => ({
  cpu: sizing?.cpu ?? from.cpu,
  ramMib: sizing?.ramMib ?? from.ramMib,
  diskGib: sizing?.diskGib ?? from.diskGib,
});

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

export const runningCopyRefusal = (
  machine: string,
  state: Machine["state"],
  savedStatePin: string | undefined,
  hostPin: string | undefined
): PinMismatch | undefined =>
  state === "running" && savedStatePin !== hostPin
    ? new PinMismatch({
        message: `machine ${machine}'s VM booted under ${savedStatePin ?? "an older host"}, and this host runs ${hostPin ?? "no pin"}, so a copy of it running would restore its saved state under the wrong one: stop it, then copy it stopped, or start it again first`,
      })
    : undefined;

export const restoreRefusal = (
  checkpoint: string,
  savedStatePin: string | undefined,
  hostPin: string | undefined
): PinMismatch | undefined =>
  savedStatePin === undefined || savedStatePin === hostPin
    ? undefined
    : new PinMismatch({
        message: `checkpoint ${checkpoint} holds RAM state saved under ${savedStatePin}, and this host runs ${hostPin ?? "no pin"}; it restores only under the same one`,
      });

export const idLength = 32;

const idPattern = new RegExp(`^[0-9a-f]{${idLength}}$`, "u");

export const newId = (): string =>
  Array.from(
    globalThis.crypto.getRandomValues(new Uint8Array(idLength / 2)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

export const isId = (text: string): boolean => idPattern.test(text);
