import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/Commands/Get.swift#L36
export const diskGiBOf = (gb: number): number =>
  Math.floor((gb * 1e9) / 1024 ** 3);

export const traits: RuntimeTraits = {
  runtime: RuntimeName.make("tart"),
  platform: "macos",
};
