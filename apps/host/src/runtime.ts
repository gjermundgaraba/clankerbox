import type {
  Handle,
  Reserved,
  Verified,
  CopyStorage,
  MachineRef,
  MachineState,
  Ref,
} from "@clankerbox/host-contract";
import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  Internal,
  Missing,
  WrongState,
  readTimeout,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Capacity,
  GuestUnavailable,
  Transfer,
  TransferFailed,
  Conflict,
  Invalid,
  Reading,
  RuntimeName,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Context, Duration, Effect, Schema } from "effect";
import type { Scope, Stream } from "effect";

export { Handle } from "@clankerbox/host-contract";

export type { MachineRef, MachineState } from "@clankerbox/host-contract";

export class CannotStart extends Schema.TaggedError<
  CannotStart,
  { readonly brand: unique symbol }
>()("CannotStart", {
  message: Schema.String,
}) {}

export const atLeast =
  (floor: string) =>
  (reported: string): boolean =>
    /^\d+\.\d+\.\d+$/u.test(reported) &&
    reported.localeCompare(floor, "en", { numeric: true }) >= 0;

export type RuntimeError = Internal;

export type RoomError = RuntimeError | Capacity;

export type StateError = Missing | WrongState;

export type Observed = ReadonlyMap<string, MachineState>;

export const stateIn = (
  observed: Observed,
  machine: Pick<MachineRef, "name">
): MachineState => observed.get(machine.name) ?? "unknown";

export type Sizes = Pick<MachineRef, "cpu" | "memoryMiB" | "diskGiB">;

export type Sizing = { readonly [K in keyof Sizes]?: Sizes[K] | undefined };

export type Identity = Pick<Ref, "name" | "instance">;

export const changes = (from: Sizes, to: Sizes): Sizing => ({
  cpu: to.cpu === from.cpu ? undefined : to.cpu,
  memoryMiB: to.memoryMiB === from.memoryMiB ? undefined : to.memoryMiB,
  diskGiB: to.diskGiB === from.diskGiB ? undefined : to.diskGiB,
});

export const sizedBy = (from: Sizes, sizing: Sizing): Sizes => ({
  cpu: sizing.cpu ?? from.cpu,
  memoryMiB: sizing.memoryMiB ?? from.memoryMiB,
  diskGiB: sizing.diskGiB ?? from.diskGiB,
});

export const stateReadWait = Duration.subtract(
  readTimeout,
  Duration.seconds(1)
);

export const timeoutFail =
  <E2>(duration: Duration.Input, error: () => E2) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | E2, R> =>
    Effect.timeoutOrElse(self, {
      duration,
      orElse: () => Effect.fail(error()),
    });

export const inTime = (what: string) =>
  timeoutFail(
    stateReadWait,
    () =>
      new Internal({
        message: `${what} didn't answer within ${Duration.format(stateReadWait)}`,
      })
  );

export interface Target {
  readonly name: string;
  readonly instance: string;
  readonly handle: Handle;
}

export const targetOf = (
  { name, instance }: Identity,
  handle: Handle
): Target => ({ name, instance, handle });

const tailLines = 20;

const tailCharacters = 4000;

export const lastLines = (text: string): string =>
  text
    .trimEnd()
    .split("\n")
    .slice(-tailLines)
    .join("\n")
    .slice(-tailCharacters);

export type Sized = Target & Sizes;

export type Held =
  | { readonly _tag: "found"; readonly machine: Sized }
  | { readonly _tag: "unread"; readonly machine: MachineRef }
  | { readonly _tag: "booting"; readonly machine: MachineRef };

export type Origin =
  | { readonly _tag: "image"; readonly image: string }
  | { readonly _tag: "copy"; readonly copy: Sized };

export interface Made {
  readonly handle: Handle;
  readonly sizes: Sizes;
}

export type Booting = "createMachine" | "startMachine";

export interface Activation {
  readonly action: Booting | "checkClone";
  readonly machine: MachineRef;
  readonly machines: readonly Held[];
}

export interface Command {
  readonly argv: readonly string[];
  readonly input: Stream.Stream<Uint8Array>;
}

export interface Execution {
  readonly output: Stream.Stream<Uint8Array, RuntimeError>;
  readonly exitCode: Effect.Effect<number, RuntimeError>;
}

export const missing = (
  runtime: RuntimeName,
  machine: Pick<MachineRef, "name">
): Missing =>
  new Missing({
    message: `machine ${machine.name} is missing from the ${runtime} runtime; delete it`,
    machine: machine.name,
  });

export const notRunning = (machine: Target, state: string) =>
  new WrongState({
    message: `machine ${machine.name} is ${state}; start it first`,
    machine: machine.name,
    state,
  });

export const missingCopy = (
  runtime: RuntimeName,
  copy: Pick<Ref, "name">
): Missing =>
  new Missing({
    message: `copy ${copy.name} is missing from the ${runtime} runtime of this host`,
    copy: copy.name,
  });

export interface Admission {
  readonly admit: (activation: Activation) => Effect.Effect<void, RoomError>;
}

export type Progress = (sample: Transfer | undefined) => void;

export interface SharedCopies {
  readonly scope: string;
  readonly probe: (copy: Verified) => Effect.Effect<void, TransferFailed>;
  readonly remove: (copy: CopyStorage) => Effect.Effect<void, TransferFailed>;
  readonly publish: (
    machine: Target,
    output: Reserved,
    progress: Progress
  ) => Effect.Effect<Verified, TransferFailed | StateError | Internal>;
  readonly make: (
    machine: Identity & Sizes,
    copy: Verified,
    progress: Progress
  ) => Effect.Effect<
    Made,
    TransferFailed | Internal | Unsizable | GuestUnavailable
  >;
}

export interface Interface {
  readonly shared?: SharedCopies;
  readonly traits: RuntimeTraits;
  readonly version: string;
  readonly checkSize: (sizes: Sizes) => Unsizable | undefined;
  readonly admission: Admission | undefined;
  readonly find: (
    machine: Identity,
    purpose?: "remove"
  ) => Effect.Effect<Handle | undefined, RuntimeError>;
  readonly checkCopy: (copy: Sized) => Effect.Effect<void, RoomError | Missing>;
  readonly derivedCopyHandle: (copy: Identity) => Handle;
  readonly observe: (
    machines: readonly Target[]
  ) => Effect.Effect<Observed, RuntimeError>;
  readonly capacity: (
    machines: readonly Held[]
  ) => Effect.Effect<readonly Reading[], RuntimeError>;
  readonly make: (
    machine: Identity & Sizes,
    origin: Origin
  ) => Effect.Effect<
    Made,
    RoomError | StateError | Unsizable | Invalid | GuestUnavailable
  >;
  readonly start: (
    machine: Target
  ) => Effect.Effect<void, RoomError | StateError | GuestUnavailable>;
  readonly prepareRunning?: (
    machine: Sized
  ) => Effect.Effect<void, RuntimeError | StateError | GuestUnavailable>;
  readonly sealBuilder?: { readonly argv: readonly [string, ...string[]] };
  readonly settle?: Effect.Effect<{
    readonly argv: readonly [string, ...string[]];
  }>;
  readonly stop: (machine: Target) => Effect.Effect<void, RuntimeError>;
  readonly delete: (
    machine: Identity & { readonly handle: Handle | undefined }
  ) => Effect.Effect<void, RuntimeError>;
  readonly publish: (
    machine: Target,
    copy: Identity
  ) => Effect.Effect<Handle, RoomError | StateError>;
  readonly resize: (
    machine: Sized,
    to: Sizes
  ) => Effect.Effect<void, RuntimeError | Unsizable>;
  readonly sizes: (machine: Target) => Effect.Effect<Sizing, RuntimeError>;
  readonly deleteCopy: (
    copy: Target & { readonly unconfirmed?: true }
  ) => Effect.Effect<void, RuntimeError | Conflict>;
  readonly exec: (
    machine: Target,
    command: Command
  ) => Effect.Effect<Execution, RuntimeError, Scope.Scope>;
}

export class Runtime extends Context.Service<Runtime, Interface>()(
  "@clankerbox/host/Runtime"
) {}
