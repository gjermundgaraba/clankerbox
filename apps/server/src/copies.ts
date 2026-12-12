import { sizeRefusal } from "@clankerbox/host-contract/traits";
import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  NotBuilt,
  sizeClasses,
  templateRef,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  NotFound,
  SizeClass,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import type { MachineRow } from "./machine-chart.ts";
import { notFound, templateOf } from "./store.ts";
import type { Lease } from "./store.ts";

export interface Spec {
  readonly base: string;
  readonly cpu: number;
  readonly ramMib: number;
  readonly diskGib: number;
  readonly tailnet: boolean;
}

export const copied = (
  name: string,
  { base, tailnet, cpu, ramMib, diskGib }: Spec,
  size: SizeClass | undefined,
  traits: RuntimeTraits
): Effect.Effect<Spec, Unsizable> => {
  if (size === undefined) {
    return Effect.succeed({ base, tailnet, cpu, ramMib, diskGib });
  }

  const to = sizeClasses[size];
  const refusal = sizeRefusal(traits, name, { cpu, ramMib, diskGib }, to);

  return refusal === undefined
    ? Effect.succeed({ base, tailnet, ...to })
    : Effect.fail(refusal);
};

export const sourceGone = (
  found: MachineRow,
  source: Lease
): NotFound | NotBuilt => {
  const template = templateOf(found.source);

  return template === undefined
    ? notFound(source.resource, source.name)
    : new NotBuilt({
        message: `build ${template} went before machine ${found.name} could clone it`,
        template: templateRef(template).template,
      });
};
