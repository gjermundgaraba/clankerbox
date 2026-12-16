import { Schema } from "effect";

export const Size = Schema.Int.check(Schema.isGreaterThan(0));

export const Sizes = Schema.Struct({
  cpu: Size,
  memoryMiB: Size,
  diskGiB: Size,
});

export type Sizes = typeof Sizes.Type;

export const mibPerGib = 1024;

/** Exactly: `32G`, `1.5G`, `512M`, `1500M`. */
export const formatMib = (mib: number): string =>
  mib >= mibPerGib && mib % (mibPerGib / 2) === 0
    ? `${mib / mibPerGib}G`
    : `${mib}M`;

/** `60G`. */
export const formatGib = (gib: number): string => `${gib}G`;

export const formatCpu = (cpu: number): string =>
  cpu === 1 ? "1 vCPU" : `${cpu} vCPUs`;
