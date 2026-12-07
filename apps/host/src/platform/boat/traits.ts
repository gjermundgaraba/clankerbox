import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  classOf,
  RuntimeName,
  sizeClasses,
} from "@gjermundgaraba/clankerbox-sdk";
import type { SizeClass, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import type { Array as Arr } from "effect";

import type { BoatType } from "./api.ts";

const classes: Readonly<Record<BoatType, SizeClass>> = {
  small: "small",
  default: "medium",
  large: "large",
  xlarge: "xlarge",
};

export const sizesOf = (type: BoatType): Sizes => sizeClasses[classes[type]];

export const typeOf = (
  offered: readonly BoatType[],
  sizes: Sizes
): BoatType | undefined => {
  const size = classOf(sizes);

  return offered.find((type) => classes[type] === size);
};

export const traits = (
  offered: Arr.NonEmptyReadonlyArray<BoatType>
): RuntimeTraits => ({
  runtime: RuntimeName.make("boat"),
  captureFrom: "either",
  sizes: offered.map((type) => classes[type]),
});
