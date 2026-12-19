import {
  NotOffered,
  Unsizable,
  readTimeout,
  replyTimeout,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Platform } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Duration, Effect, Option, Stream } from "effect";

import type { Reached } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";
import type { Placement } from "./store.ts";

const placementTime = Duration.times(
  Duration.sum(readTimeout, replyTimeout),
  0.5
);

export const beforeAdmission = <A, E>(search: Effect.Effect<A, E>) =>
  Effect.timeoutOrElse(search, {
    duration: placementTime,
    orElse: () =>
      Effect.fail(
        new Action.Unavailable({
          message: `placement didn't finish within ${Duration.format(placementTime)}; no host selected`,
        })
      ),
  });

export const after = (candidates: readonly string[], host: string) =>
  candidates.slice(candidates.indexOf(host) + 1);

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
      untried: after(held.untried, next.host),
    };
  }

  const making = next.state === "making.sent" && next.handle === undefined;

  const mayMove =
    (next.state === "undoing.due" || next.state === "undoing.sent") &&
    next.error?._tag === "Capacity" &&
    held.untried.length > 0;

  return making || mayMove ? held : undefined;
};

export const placeBase = Effect.fnUntraced(function* (
  reached: Stream.Stream<Reached>,
  base: string,
  platform: Platform,
  required?: string
) {
  const reasons: string[] = [];
  let unanswered = false;
  let unsizable = false;

  const chosen = yield* reached.pipe(
    Stream.map(({ member, info, problem }) => {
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
      } else if (
        binding === undefined ||
        (required !== undefined && required !== binding)
      ) {
        reasons.push(`${member.id} does not offer a bound base ${base}`);
      } else if (info.unsizable === undefined) {
        return { info, source: { type: "base", name: base, binding } as const };
      } else {
        unsizable = true;
        reasons.push(`${member.id}: ${info.unsizable.message}`);
      }

      return undefined;
    }),
    Stream.filter((value) => value !== undefined),
    Stream.runHead
  );

  if (Option.isSome(chosen)) {
    return chosen.value;
  }

  const message = `no available ${platform} host offers base ${base} at the requested size: ${reasons.join("; ")}`;

  const refusal = unsizable
    ? new Unsizable({ message })
    : new NotOffered({ message, base });

  return yield* unanswered ? new Action.Unavailable({ message }) : refusal;
});
