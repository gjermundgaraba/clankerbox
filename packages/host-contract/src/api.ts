import {
  Transfer,
  TransferFailed,
  Conflict,
  GuestUnavailable,
  Capacity,
  HostError,
  Internal,
  Invalid,
  Machine,
  Missing,
  Name,
  Reading,
  Builder,
  buildSteps,
  HookCommand,
  OperationEnv,
  StartupHook,
  Size,
  Sizes,
  WrongState,
  Unsizable,
} from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Schema } from "effect";

import { RuntimeTraits } from "./traits.ts";

export const Handle = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.brand("Handle")
);

export type Handle = typeof Handle.Type;

const identity = {
  name: Name,
  instance: Schema.String,
  handle: Schema.optionalKey(Handle),
};

export const Ref = Schema.Struct(identity);

export type Ref = typeof Ref.Type;

export const MachineRef = Schema.Struct({
  ...identity,
  ...Sizes.fields,
});

export type MachineRef = typeof MachineRef.Type;

const destination = {
  scope: Schema.NonEmptyString,
  instance: Schema.NonEmptyString,
};

export const Reserved = Schema.TaggedStruct("reserved", destination);

export type Reserved = typeof Reserved.Type;

export const Verified = Schema.TaggedStruct("verified", {
  ...destination,
  format: Schema.NonEmptyString,
  compatibility: Schema.NonEmptyString,
  bytes: Size,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

export type Verified = typeof Verified.Type;

export const CopyStorage = Schema.Union([Reserved, Verified]);

export type CopyStorage = typeof CopyStorage.Type;

export const CopyDestination = Schema.Struct({
  ...identity,
  storage: Schema.optionalKey(CopyStorage),
});

export type CopyDestination = typeof CopyDestination.Type;

export const CopyRef = Schema.Struct({
  ...CopyDestination.fields,
  ...Sizes.fields,
});

export type CopyRef = typeof CopyRef.Type;

export const MachineState = Schema.Literals([
  ...Machine.fields.state.literals,
  "restricted",
]);

export type MachineState = typeof MachineState.Type;

export const powerOf = (state: MachineState) =>
  state === "restricted" ? "running" : state;

export const Source = Schema.Union([
  Schema.TaggedStruct("base", {
    base: Schema.String,
    binding: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("copy", {
    copy: CopyRef,
  }),
]);

export type Source = typeof Source.Type;

const otherMachinesOnHost = { machines: Schema.Array(MachineRef) };

const Command = Schema.Struct({
  ...HookCommand.fields,
  env: Schema.optionalKey(OperationEnv),
});

const hooked = { hook: Schema.optionalKey(Command) };

export const Clone = Schema.Struct({
  machine: MachineRef,
  copy: CopyRef,
  ...otherMachinesOnHost,
});

export type Clone = typeof Clone.Type;

export const Step = Schema.Union([
  Schema.TaggedStruct("make", {
    machine: MachineRef,
    source: Source,
    builder: Schema.optionalKey(Builder),
    ...otherMachinesOnHost,
  }),
  Schema.TaggedStruct("start", {
    wake: Schema.Boolean,
    machine: MachineRef,
    ...otherMachinesOnHost,
  }),
  Schema.TaggedStruct("startup", {
    machine: MachineRef,
    hook: StartupHook,
    command: Schema.Union([Command, Schema.Literal("inputsLost")]),
  }),
  Schema.TaggedStruct("stop", { machine: MachineRef, ...hooked }),
  Schema.TaggedStruct("remove", {
    machine: Ref,
    ...hooked,
  }),
  Schema.TaggedStruct("resize", {
    machine: MachineRef,
    to: Sizes,
    ...hooked,
  }),
  Schema.TaggedStruct("publish", {
    machine: MachineRef,
    copy: CopyDestination,
  }),
  Schema.TaggedStruct("deleteCopy", { copy: CopyDestination }),
]);

export type Step = typeof Step.Type;

export const Scope = Schema.Struct({
  resource: Schema.Literals(["machine", "copy"]),
  name: Schema.String,
});

export type Scope = typeof Scope.Type;

export const Operation = Schema.Struct({
  id: Schema.String,
  boot: Schema.String,
  scope: Scope,
  sequence: Schema.Int,
  step: Step,
});

export type Operation = typeof Operation.Type;

export const defaultBuildTimeoutSeconds = 600;

export const Measured = Schema.Struct({
  cpu: Size,
  memoryMiB: Size,
  diskGiB: Schema.optionalKey(Size),
});

export const Outcome = Schema.Struct({
  storage: Schema.optionalKey(Verified),
  buildStep: Schema.optionalKey(
    Schema.Literals(["preparation", ...buildSteps])
  ),
  handle: Schema.optionalKey(Handle),
  sizes: Schema.optionalKey(Measured),
  prepared: Schema.optionalKey(Schema.Literal(true)),
  stoppedForResize: Schema.optionalKey(Schema.Literal(true)),
  reservedMiB: Schema.optionalKey(Size),
  cleared: Schema.optionalKey(Schema.Literal(true)),
});

export type Outcome = typeof Outcome.Type;

export const Report = Schema.Struct({
  id: Schema.String,
  boot: Schema.String,
  status: Schema.Literals(["running", "done", "failed", "cancelled", "absent"]),
  transfer: Schema.optionalKey(Transfer),
  outcome: Outcome,
  error: Schema.optionalKey(HostError),
});

export type Report = typeof Report.Type;

export const HostInfo = Schema.Struct({
  id: Schema.String,
  storageScope: Schema.optionalKey(Schema.NonEmptyString),
  traits: RuntimeTraits,
  version: Schema.String,
  runtimeVersion: Schema.String,
  unsizable: Schema.optionalKey(Unsizable),
  baseSources: Schema.Record(Schema.String, Schema.NonEmptyString),
  boot: Schema.String,
}).annotate({ identifier: "HostInfo" });

export type HostInfo = typeof HostInfo.Type;

const ById = Schema.Struct({ id: Schema.String });

const read = { caller: Action.Anyone, readOnly: true } as const;

const write = { caller: Action.Anyone, readOnly: false } as const;

export const memberPath = (id: string) => `/members/${id}`;

export const HostHttp = ActionHttp.make(
  [
    Action.make("readHost", {
      ...read,
      error: [Invalid] as const,
      description: "Read what the control plane needs to know of this host.",
      input: Schema.Struct({ sizes: Schema.optionalKey(Sizes) }),
      success: HostInfo,
    }),
    Action.make("checkClone", {
      ...read,
      error: [
        Invalid,
        Internal,
        Missing,
        Capacity,
        Unsizable,
        TransferFailed,
      ] as const,
      description:
        "Check this native copy and available room without reserving resources.",
      input: Clone,
      success: Schema.Null,
    }),
    Action.make("readMachines", {
      ...read,
      error: [Invalid, Internal] as const,
      description:
        "Read each machine's state from the runtime. A machine it couldn't read is unknown.",
      input: Schema.Struct({ machines: Schema.Array(Ref) }),
      success: Schema.Array(Schema.Struct({ name: Name, state: MachineState })),
    }),
    Action.make("readSizes", {
      ...read,
      error: [Invalid, Missing, Internal] as const,
      description:
        "Measure the allocation. Omit knownDisk when the disk must be measured too.",
      input: Schema.Struct({
        target: Ref,
        knownDisk: Schema.optionalKey(Size),
        purpose: Schema.optionalKey(Schema.Literal("recovery")),
      }),
      success: Sizes,
    }),
    Action.make("readCapacity", {
      ...read,
      error: [Invalid, Internal] as const,
      description:
        "Read this host's resources, counting the machines given and the ones booting.",
      input: Schema.Struct({ machines: Schema.Array(MachineRef) }),
      success: Schema.Array(Reading),
    }),
    Action.make("runOperation", {
      ...write,
      error: [Invalid, Conflict] as const,
      description:
        "Start an operation and answer at once. Conflict refuses a sequence the scope has seen, or another host process's operation.",
      input: Operation,
      success: Report,
    }),
    Action.make("waitOperation", {
      ...read,
      error: [Invalid] as const,
      description:
        "Report an operation, waiting a few seconds for it to end when it still runs.",
      input: ById,
      success: Report,
    }),
    Action.make("cancelOperation", {
      ...write,
      error: [Invalid] as const,
      description:
        "Cut an operation short. Its report turns cancelled only once its step has ended.",
      input: ById,
    }),
    Action.make("collectOperation", {
      ...write,
      error: [Invalid] as const,
      description:
        "Forget a finished operation, once its report is safely stored.",
      input: ById,
    }),
  ],
  { prefix: "/host" }
);

// Effect sends an empty 503 when the server interrupts a request:
// https://github.com/Effect-TS/effect/blob/effect@4.2.0/packages/effect/src/http/HttpServerError.ts#L339-L342
// https://github.com/Effect-TS/effect/blob/effect@4.2.0/packages/effect/src/http/HttpServerError.ts#L382
export const stoppingStatus = 503;

export const hostActionsByName = Action.byName(HostHttp.actions);

export type HostAction = keyof typeof hostActionsByName;

export const HostSession = {
  input: Schema.Struct({ machine: MachineRef }),
  error: Schema.Union([
    Action.Forbidden,
    Invalid,
    Missing,
    GuestUnavailable,
    WrongState,
    Internal,
  ]),
};
