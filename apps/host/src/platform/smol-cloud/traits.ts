import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";

export const traits = (
  most: RuntimeTraits["limits"]["most"]
): RuntimeTraits => ({
  runtime: RuntimeName.make("smol-cloud"),
  captureFrom: "either",
  copies: "grow",
  resize: "grow",
  sizes: { _tag: "free" },
  limits: { least: {}, most },
});
