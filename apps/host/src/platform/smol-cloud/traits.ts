import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";

export const traits = (
  most: RuntimeTraits["limits"]["most"]
): RuntimeTraits => ({
  runtime: RuntimeName.make("smol-cloud"),
  images: "references",
  captureFrom: "either",
  copies: "grow",
  resize: { running: "grow", stopped: "grow" },
  sizes: { _tag: "free" },
  limits: { least: {}, most },
});
