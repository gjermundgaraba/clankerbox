import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";

export const traits: RuntimeTraits = {
  runtime: RuntimeName.make("agent-sandbox"),
  captureFrom: "either",
  copies: "any",
  resize: "any",
  sizes: { _tag: "free" },
  limits: { least: {}, most: {} },
};
