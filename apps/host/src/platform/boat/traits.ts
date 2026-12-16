import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";
import type { Sizes } from "@gjermundgaraba/clankerbox-sdk";

import type { BoatType } from "./api.ts";

const allocations: Readonly<Record<BoatType, Sizes>> = {
  small: { cpu: 2, memoryMiB: 4096, diskGiB: 80 },
  default: { cpu: 4, memoryMiB: 8192, diskGiB: 80 },
  large: { cpu: 8, memoryMiB: 16_384, diskGiB: 149 },
  xlarge: { cpu: 16, memoryMiB: 32_768, diskGiB: 251 },
};

export const sizesOf = (type: BoatType): Sizes => allocations[type];

export const typeOf = (
  offered: readonly BoatType[],
  sizes: Sizes
): BoatType | undefined =>
  offered.find((type) => {
    const given = sizesOf(type);

    return (
      given.cpu === sizes.cpu &&
      given.memoryMiB === sizes.memoryMiB &&
      given.diskGiB === sizes.diskGiB
    );
  });

export const traits: RuntimeTraits = {
  runtime: RuntimeName.make("boat"),
  platform: "linux",
};
