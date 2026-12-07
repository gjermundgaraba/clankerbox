import type { MachineState } from "@clankerbox/host-contract";
import { resizeRefusal, sizeRefusal } from "@clankerbox/host-contract/traits";
import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  isResting,
  NotBuilt,
  sizeClasses,
  templateRef,
  WrongState,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Internal,
  NotFound,
  SizeClass,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option } from "effect";

import { phaseOf } from "./machine-chart.ts";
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

  const refusal = sizeRefusal(traits, name, { cpu, ramMib, diskGib }, size);

  return refusal === undefined
    ? Effect.succeed({ base, tailnet, ...sizeClasses[size] })
    : Effect.fail(refusal);
};

const restingAs = (
  found: MachineRow,
  seen: MachineState
): "running" | "stopped" | undefined =>
  isResting(phaseOf(found.state)) && (seen === "running" || seen === "stopped")
    ? seen
    : undefined;

export const uncopiable = (
  source: MachineRow,
  seen: MachineState,
  { captureFrom }: RuntimeTraits,
  action: "fork" | "capture"
): WrongState | undefined => {
  const resting = restingAs(source, seen);

  if (
    resting === undefined ||
    resting === captureFrom ||
    captureFrom === "either"
  ) {
    return undefined;
  }

  return new WrongState({
    message: `machine ${source.name} is ${seen}, and its host copies a machine only running: start it, then ${action} it`,
    machine: source.name,
    state: seen,
  });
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
      : resizeRefusal(traits, found.name, was, found);
  });
