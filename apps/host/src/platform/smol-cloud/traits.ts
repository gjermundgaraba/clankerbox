import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  RuntimeName,
  SizeClass,
  sizeClasses,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Sizes } from "@gjermundgaraba/clankerbox-sdk";

export const within = (sizes: Sizes, most: Sizes): boolean =>
  sizes.cpu <= most.cpu &&
  sizes.ramMib <= most.ramMib &&
  sizes.diskGib <= most.diskGib;

export const traits = (most: Sizes): RuntimeTraits => ({
  runtime: RuntimeName.make("smol-cloud"),
  captureFrom: "either",
  sizes: SizeClass.literals.filter((size) => within(sizeClasses[size], most)),
});
