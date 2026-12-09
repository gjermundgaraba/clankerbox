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
import { notFound } from "./store.ts";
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

  const refusal = sizeRefusal(
    traits,
    name,
    { cpu, ramMib, diskGib },
    sizeClasses[size]
  );

  return refusal === undefined
    ? Effect.succeed({ base, tailnet, ...sizeClasses[size] })
    : Effect.fail(refusal);
};

export const refusedBySource = (
  store: Store,
  found: MachineRow,
  traits: RuntimeTraits
): Effect.Effect<NotFound | NotBuilt | Unsizable | undefined, Internal> =>
  Effect.gen(function* () {
    const { source } = found;

    if (source.kind === "base") {
      return undefined;
    }

    const from: Option.Option<Spec> =
      source.kind === "machine"
        ? yield* store.findMachine(source.name)
        : yield* store.findCheckpoint(source.name);

    if (Option.isNone(from)) {
      return found.template === undefined
        ? notFound(source.kind, source.name)
        : new NotBuilt({
            message: `build ${found.template} went before machine ${found.name} could clone it`,
            template: templateRef(found.template).template,
          });
    }

    const was = from.value;

    return found.cpu === was.cpu &&
      found.ramMib === was.ramMib &&
      found.diskGib === was.diskGib
      ? undefined
      : sizeRefusal(traits, found.name, was, found);
  });
