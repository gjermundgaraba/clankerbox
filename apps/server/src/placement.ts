import type { HostInfo } from "@clankerbox/host-contract";
import {
  fitted,
  formatSizes,
  givenSizes,
} from "@clankerbox/host-contract/traits";
import { NotOffered, Unsizable } from "@gjermundgaraba/clankerbox-sdk";
import type { RuntimeName, Sizes } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Array as Arr, Result } from "effect";

import type { Reached } from "./hosts.ts";
import type { Source } from "./store.ts";

interface Miss {
  readonly why: string;
  readonly unsized?: true;
}

const missed = (why: string): Miss => ({ why });

const unsized = (info: HostInfo, sizes: Sizes): Miss => ({
  why:
    info.traits.sizes._tag === "classes"
      ? `has no size class of ${formatSizes(sizes)}, and gives ${givenSizes(info.traits)}`
      : `gives ${givenSizes(info.traits)}, not ${formatSizes(sizes)}`,
  unsized: true,
});

const sifted = <A>(
  reached: readonly Reached[],
  take: (info: HostInfo) => Result.Result<A, Miss>
) => {
  const taken: A[] = [];
  const misses: string[] = [];
  let unsizable = false;
  let noReply = false;

  const passed = (host: string, miss: Miss) => {
    misses.push(`${host} ${miss.why}`);
    unsizable ||= miss.unsized === true;
  };

  for (const { member, info, problem } of reached) {
    if (member.draining) {
      passed(member.id, missed("is draining"));
    } else if (problem?._tag === "Incompatible") {
      passed(member.id, missed(`can't be used: ${problem.message}`));
    } else if (info === undefined) {
      noReply = true;
      misses.push(`${member.id} failed: ${problem.message}`);
    } else {
      const took = take(info);

      if (Result.isSuccess(took)) {
        taken.push(took.success);
      } else {
        passed(member.id, took.failure);
      }
    }
  }

  return { taken, reasons: misses.join("; "), noReply, unsizable };
};

export interface Ask {
  readonly sizes: Sizes;
  readonly host: string | undefined;
  readonly tailnet: boolean;
}

const unjoined = (
  info: HostInfo,
  { tailnet }: Pick<Ask, "tailnet">
): Miss | undefined =>
  tailnet && !info.joins
    ? missed("joins no machine to the tailnet")
    : undefined;

export const unjoinedCopy = (
  info: HostInfo,
  from: { readonly base: string; readonly tailnet: boolean },
  source: string
): NotOffered | undefined => {
  const miss = unjoined(info, from);

  return miss === undefined
    ? undefined
    : new NotOffered({
        message: `${source} requests the tailnet, as its copy would, and its host ${info.id} ${miss.why}`,
        base: from.base,
      });
};

const onTailnet = ({ tailnet }: Ask) => (tailnet ? " on the tailnet" : "");

const among = (
  reached: readonly Reached[],
  { host }: Ask
): Result.Result<readonly Reached[], string> => {
  if (host === undefined) {
    return Result.succeed(reached);
  }

  const named = reached.filter(({ member }) => member.id === host);

  return named.length === 0
    ? Result.fail(`the control plane knows no host ${host}`)
    : Result.succeed(named);
};

export const placing = (
  reached: readonly Reached[],
  base: string,
  runtime: RuntimeName,
  ask: Ask
): Result.Result<
  Arr.NonEmptyReadonlyArray<HostInfo>,
  NotOffered | Unsizable | Action.Unavailable
> => {
  const named = among(reached, ask);

  if (Result.isFailure(named)) {
    return Result.fail(new NotOffered({ message: named.failure, base }));
  }

  const { taken, reasons, noReply, unsizable } = sifted(
    named.success,
    (info) => {
      if (info.traits.runtime !== runtime) {
        return Result.fail(missed(`runs ${info.traits.runtime}`));
      }

      if (!info.bases.includes(base)) {
        return Result.fail(
          missed(
            `offers ${info.bases.length > 0 ? info.bases.join(", ") : "no bases"}`
          )
        );
      }

      const off = unjoined(info, ask);

      if (off !== undefined) {
        return Result.fail(off);
      }

      return fitted(info.traits, ask.sizes)
        ? Result.succeed(info)
        : Result.fail(unsized(info, ask.sizes));
    }
  );

  if (Arr.isReadonlyArrayNonEmpty(taken)) {
    return Result.succeed(taken);
  }

  if (noReply) {
    return Result.fail(
      new Action.Unavailable({
        message: `no ${runtime} host answered that can take base ${base}${onTailnet(ask)}: ${reasons}`,
      })
    );
  }

  return Result.fail(
    unsizable
      ? new Unsizable({
          message: `no ${runtime} host that offers base ${base}${onTailnet(ask)} gives the sizes asked: ${reasons}`,
        })
      : new NotOffered({
          message: `no ${runtime} host offers base ${base}${onTailnet(ask)}: ${reasons}`,
          base,
        })
  );
};

export interface Candidate {
  readonly host: string;
  readonly source: Source;
}
