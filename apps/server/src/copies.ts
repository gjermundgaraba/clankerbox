import { sizeRefusal } from "@clankerbox/host-contract/traits";
import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  NotBuilt,
  sizeClasses,
  templateRef,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Internal,
  NotFound,
  SizeClass,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";

import type { MachineRow } from "./machine-chart.ts";
import { notFound, templateOf } from "./store.ts";
import type { Interface as Store } from "./store.ts";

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

export const refusedBySource = (
  store: Store,
  found: MachineRow
): Effect.Effect<NotFound | NotBuilt | undefined, Internal> =>
  Effect.gen(function* () {
    const { source } = found;

    if (source.kind === "base" || source.kind === "build") {
      return undefined;
    }

    const exists =
      source.kind === "machine"
        ? Option.isSome(yield* store.findMachine(source.name))
        : Option.isSome(yield* store.findCheckpoint(source.name));

    if (exists) {
      return undefined;
    }

    const template = templateOf(source);

    return template === undefined
      ? notFound(source.kind, source.name)
      : new NotBuilt({
          message: `build ${template} went before machine ${found.name} could clone it`,
          template: templateRef(template).template,
        });
  });
