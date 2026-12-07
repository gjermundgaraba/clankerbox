import {
  formatCpu,
  formatGib,
  formatMib,
  PinMismatch,
  RuntimeName,
  Size,
  Sizes,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Schema } from "effect";

const Bounds = Schema.Struct({
  cpu: Schema.optionalKey(Size),
  ramMib: Schema.optionalKey(Size),
  diskGib: Schema.optionalKey(Size),
});

type Bounds = typeof Bounds.Type;

export const RuntimeTraits = Schema.Struct({
  runtime: RuntimeName,
  captureFrom: Schema.Literals(["running", "either"]),
  copies: Schema.Literals(["grow", "any"]),
  resize: Schema.Literals(["grow", "any"]),
  sizes: Schema.Union([
    Schema.TaggedStruct("free", {}),
    Schema.TaggedStruct("classes", {
      classes: Schema.NonEmptyArray(
        Schema.Struct({ name: Schema.String, ...Sizes.fields })
      ),
    }),
  ]),
  limits: Schema.Struct({ least: Bounds, most: Bounds }),
}).annotate({ identifier: "RuntimeTraits" });

export type RuntimeTraits = typeof RuntimeTraits.Type;

const same = (from: Sizes, to: Sizes): boolean =>
  to.cpu === from.cpu &&
  to.ramMib === from.ramMib &&
  to.diskGib === from.diskGib;

const sizeNames = ["cpu", "ramMib", "diskGib"] as const;

type SizeName = (typeof sizeNames)[number];

const amount = (size: SizeName, value: number): string => {
  switch (size) {
    case "cpu": {
      return formatCpu(value);
    }

    case "ramMib": {
      return `${formatMib(value)} of RAM`;
    }

    case "diskGib": {
      return `${formatGib(value)} of disk`;
    }
  }
};

export const formatSizes = (bounds: Bounds): string => {
  const each = sizeNames.flatMap((size) => {
    const bound = bounds[size];

    return bound === undefined ? [] : [amount(size, bound)];
  });

  return each.length < 2
    ? each.join("")
    : `${each.slice(0, -1).join(", ")} and ${each.at(-1) ?? ""}`;
};

const bounded = ({ least, most }: RuntimeTraits["limits"], sizes: Sizes) =>
  sizeNames.every(
    (size) =>
      sizes[size] >= (least[size] ?? 0) &&
      sizes[size] <= (most[size] ?? Number.POSITIVE_INFINITY)
  );

export const fitted = (traits: RuntimeTraits, sizes: Sizes): boolean =>
  bounded(traits.limits, sizes) &&
  (traits.sizes._tag === "free" ||
    traits.sizes.classes.some((given) => same(given, sizes)));

export const givenSizes = (traits: RuntimeTraits): string => {
  if (traits.sizes._tag === "classes") {
    return `only its size classes ${traits.sizes.classes
      .map(
        (given) =>
          `${given.name} (${sizeNames.map((size) => amount(size, given[size])).join(", ")})`
      )
      .join(", ")}`;
  }

  const least = formatSizes(traits.limits.least);
  const most = formatSizes(traits.limits.most);

  return [
    "any sizes",
    ...(least === "" ? [] : [`from ${least}`]),
    ...(most === "" ? [] : [`up to ${most}`]),
  ].join(" ");
};

export const resizeRefusal = (
  traits: RuntimeTraits,
  name: string,
  from: Sizes,
  to: Sizes
): Unsizable | undefined => {
  const { runtime } = traits;

  if (to.diskGib < from.diskGib && traits.sizes._tag === "free") {
    return new Unsizable({
      message: `machine ${name}'s disk is ${formatGib(from.diskGib)}, and a disk only grows`,
    });
  }

  if (traits.resize === "grow" && to.ramMib < from.ramMib) {
    return new Unsizable({
      message: `the ${runtime} runtime only grows a machine's RAM, and ${name} has ${formatMib(from.ramMib)}`,
    });
  }

  return fitted(traits, to)
    ? undefined
    : new Unsizable({
        message: `the ${runtime} runtime gives ${givenSizes(traits)}, and ${name} was asked ${formatSizes(to)}`,
      });
};

export const copyRefusal = (
  traits: RuntimeTraits,
  name: string,
  copy: "fork" | "restore",
  from: Sizes,
  to: Sizes
): Unsizable | undefined => {
  if (!fitted(traits, to)) {
    return new Unsizable({
      message: `machine ${name}'s host gives ${givenSizes(traits)}, and it was asked ${formatSizes(to)}`,
    });
  }

  const shrunkDisk = `machine ${name}'s disk of ${formatGib(to.diskGib)} is below its source's ${formatGib(from.diskGib)}, and a disk only grows`;

  const refused = (() => {
    switch (traits.copies) {
      case "grow": {
        if (to.diskGib < from.diskGib) {
          return shrunkDisk;
        }

        return to.ramMib >= from.ramMib
          ? undefined
          : `machine ${name}'s host copies a machine only at its source's RAM or more, so its RAM only grows from the source's ${formatMib(from.ramMib)}`;
      }

      case "any": {
        return to.diskGib >= from.diskGib ||
          (copy === "fork" && traits.sizes._tag === "classes")
          ? undefined
          : shrunkDisk;
      }
    }
  })();

  return refused === undefined
    ? undefined
    : new Unsizable({ message: refused });
};

export const stopsBeforeCapture = (traits: RuntimeTraits): boolean =>
  traits.captureFrom !== "running";

export const fetchable = (from: RuntimeName, to: RuntimeTraits): boolean =>
  from === to.runtime;

export const pinRefusal = (
  of:
    | { readonly copyOfRunning: string }
    | { readonly restoreOfAnyCheckpoint: string },
  savedStatePin: string | undefined,
  hostPin: string | undefined
): PinMismatch | undefined => {
  if (
    savedStatePin === hostPin ||
    ("restoreOfAnyCheckpoint" in of && savedStatePin === undefined)
  ) {
    return undefined;
  }

  const host = hostPin ?? "no pin";

  if ("copyOfRunning" in of) {
    return new PinMismatch({
      message: `machine ${of.copyOfRunning}'s VM booted under ${savedStatePin ?? "an older host"}, and this host runs ${host}, so a copy of it running would restore its saved state under the wrong one: stop it, then copy it stopped, or start it again first`,
    });
  }

  return new PinMismatch({
    message: `checkpoint ${of.restoreOfAnyCheckpoint} holds RAM state saved under ${savedStatePin}, and this host runs ${host}; it restores only under the same one`,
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
