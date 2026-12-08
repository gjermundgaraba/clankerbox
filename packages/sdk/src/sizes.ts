import { Schema } from "effect";

export const Size = Schema.Int.check(Schema.isGreaterThan(0));

export const Sizes = Schema.Struct({
  cpu: Size,
  ramMib: Size,
  diskGib: Size,
});

export type Sizes = typeof Sizes.Type;

export const mibPerGib = 1024;

export const SizeClass = Schema.Literals([
  "small",
  "medium",
  "large",
  "xlarge",
]);

export type SizeClass = typeof SizeClass.Type;

/**
 * The machine sizes a caller names, the same on every runtime: boat's four machine types, as boat's
 * guest reads their disks, as boat gives only those. A runtime offers the classes it can give. A
 * class's numbers never change, as a machine's class is read from its exact numbers, so a provider
 * type that changes joins as a new class. A class joins the list only in a minor release, as an
 * older peer can't read a newer name.
 */
export const sizeClasses = {
  small: { cpu: 2, ramMib: 4 * mibPerGib, diskGib: 80 },
  medium: { cpu: 4, ramMib: 8 * mibPerGib, diskGib: 80 },
  large: { cpu: 8, ramMib: 16 * mibPerGib, diskGib: 149 },
  xlarge: { cpu: 16, ramMib: 32 * mibPerGib, diskGib: 251 },
} as const satisfies Readonly<Record<SizeClass, Sizes>>;

/** The class whose numbers `sizes` are, if any. */
export const classOf = (sizes: Sizes): SizeClass | undefined =>
  SizeClass.literals.find((name) => {
    const given = sizeClasses[name];

    return (
      given.cpu === sizes.cpu &&
      given.ramMib === sizes.ramMib &&
      given.diskGib === sizes.diskGib
    );
  });

/** The sizes of `sizes` and, when they are a class, its name as `size`. */
export const withClass = ({
  cpu,
  ramMib,
  diskGib,
}: Sizes): Sizes & { readonly size?: SizeClass } => {
  const sizes = { cpu, ramMib, diskGib };
  const size = classOf(sizes);

  return size === undefined ? sizes : { ...sizes, size };
};

/** Exactly: `32G`, `1.5G`, `512M`, `1500M`. */
export const formatMib = (mib: number): string =>
  mib >= mibPerGib && mib % (mibPerGib / 2) === 0
    ? `${mib / mibPerGib}G`
    : `${mib}M`;

/** `60G`. */
export const formatGib = (gib: number): string => `${gib}G`;

export const formatCpu = (cpu: number): string =>
  cpu === 1 ? "1 vCPU" : `${cpu} vCPUs`;
