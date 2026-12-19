import { NotOffered, Unsizable } from "@gjermundgaraba/clankerbox-sdk";
import type { Platform } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Result } from "effect";

import type { Reached, Fresh } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";
import type { Placement } from "./store.ts";

export const stillNeeded = (
  held: Placement,
  next: MachineRow | "removed"
): Placement | undefined => {
  if (next === "removed") {
    return;
  }

  if (next.state === "making.due") {
    return {
      ...held,
      untried: held.untried.slice(held.untried.indexOf(next.host) + 1),
    };
  }

  const making = next.state === "making.sent" && next.handle === undefined;

  const mayMove =
    (next.state === "undoing.due" || next.state === "undoing.sent") &&
    next.error?._tag === "Capacity" &&
    held.untried.length > 0;

  return making || mayMove ? held : undefined;
};

export const placing = (
  reached: readonly Reached[],
  base: string,
  platform: Platform
) => {
  const taken: Array<{ readonly info: Fresh; readonly binding: string }> = [];
  const reasons: string[] = [];
  let unanswered = false;
  let unsizable = false;

  for (const { member, info, problem } of reached) {
    const binding =
      info && Object.hasOwn(info.baseSources, base)
        ? info.baseSources[base]
        : undefined;

    if (member.draining) {
      reasons.push(`${member.id} is draining`);
    } else if (info === undefined) {
      unanswered ||= problem._tag !== "Incompatible";
      reasons.push(`${member.id}: ${problem.message}`);
    } else if (info.traits.platform !== platform) {
      reasons.push(`${member.id} runs ${info.traits.platform}`);
    } else if (binding === undefined) {
      reasons.push(`${member.id} does not offer a bound base ${base}`);
    } else if (info.unsizable === undefined) {
      taken.push({ info, binding });
    } else {
      unsizable = true;
      reasons.push(`${member.id}: ${info.unsizable.message}`);
    }
  }

  const [first, ...others] = taken;

  if (first !== undefined) {
    return Result.succeed({
      info: first.info,
      source: { type: "base", name: base, binding: first.binding } as const,
      untried: others
        .filter((other) => other.binding === first.binding)
        .map((other) => other.info.id),
    });
  }

  const message = `no available ${platform} host offers base ${base} at the requested size: ${reasons.join("; ")}`;

  const refusal = unsizable
    ? new Unsizable({ message })
    : new NotOffered({ message, base });

  return Result.fail(
    unanswered ? new Action.Unavailable({ message }) : refusal
  );
};
