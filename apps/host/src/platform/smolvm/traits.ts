import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName, SizeClass } from "@gjermundgaraba/clankerbox-sdk";

export const traits: RuntimeTraits = {
  runtime: RuntimeName.make("smolvm"),
  captureFrom: "either",
  sizes: SizeClass.literals,
};
