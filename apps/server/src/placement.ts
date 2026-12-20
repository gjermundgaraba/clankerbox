import {
  NotOffered,
  Unsizable,
  readTimeout,
  replyTimeout,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Platform, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Array as Arr, Duration, Effect, Option, Result, Stream } from "effect";

import type { Interface as Hosts, Member } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";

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

export const stillNeeded = (next: MachineRow | "removed") =>
  next !== "removed" &&
  (next.state === "making.due" ||
    (next.state === "making.sent" && next.handle === undefined) ||
    ((next.state === "undoing.due" || next.state === "undoing.sent") &&
      next.error?._tag === "Capacity"));

export const eligible = (
  candidates: readonly Member[],
  host: string,
  source: MachineRow["source"]
) =>
  candidates.some(
    (member) =>
      member.id === host &&
      member.eligible(source.type === "base" ? "base" : "copy")
  );

export const placeBase = Effect.fnUntraced(function* (
  hosts: Hosts,
  sizes: Sizes,
  {
    name: base,
    platform,
    binding: required,
  }: {
    readonly name: string;
    readonly platform: Platform;
    readonly binding?: string;
  },
  members: readonly Member[]
) {
  const [candidates, reasons] = Arr.partition(members, (member) =>
    member.draining
      ? Result.fail(`${member.id} is draining`)
      : Result.succeed(member)
  );

  let unanswered = false;
  let unsizable = false;

  const chosen = yield* hosts.checkSizes(sizes, candidates).pipe(
    Stream.map(({ member, info, problem }) => {
      const binding =
        info && Object.hasOwn(info.baseSources, base)
          ? info.baseSources[base]
          : undefined;

      if (info === undefined) {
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
    return { ...chosen.value, candidates };
  }

  const message = `no available ${platform} host offers base ${base} at the requested size: ${reasons.join("; ")}`;

  const refusal = unsizable
    ? new Unsizable({ message })
    : new NotOffered({ message, base });

  return yield* unanswered ? new Action.Unavailable({ message }) : refusal;
});
