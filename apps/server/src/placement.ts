import { NotOffered } from "@gjermundgaraba/clankerbox-sdk";
import type { Platform } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Array as Arr, Result } from "effect";

import type { Reached, Fresh } from "./hosts.ts";

export const placing = (
  reached: readonly Reached[],
  base: string,
  platform: Platform
): Result.Result<
  Arr.NonEmptyReadonlyArray<Fresh>,
  NotOffered | Action.Unavailable
> => {
  const taken: Fresh[] = [];
  const reasons: string[] = [];
  let unanswered = false;

  for (const { member, info, problem } of reached) {
    if (member.draining) {
      reasons.push(`${member.id} is draining`);
    } else if (info === undefined) {
      unanswered ||= problem._tag !== "Incompatible";
      reasons.push(`${member.id}: ${problem.message}`);
    } else if (info.traits.platform !== platform) {
      reasons.push(`${member.id} runs ${info.traits.platform}`);
    } else if (
      !info.bases.includes(base) ||
      !Object.hasOwn(info.baseSources, base)
    ) {
      reasons.push(`${member.id} does not offer a bound base ${base}`);
    } else {
      taken.push(info);
    }
  }

  if (Arr.isReadonlyArrayNonEmpty(taken)) {
    return Result.succeed(taken);
  }

  const message = `no available ${platform} host offers base ${base}: ${reasons.join("; ")}`;

  return Result.fail(
    unanswered
      ? new Action.Unavailable({ message })
      : new NotOffered({ message, base })
  );
};
