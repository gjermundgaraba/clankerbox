import {
  endTimeout,
  Transfer,
  TransferFailed,
  Conflict,
  Capacity,
  Executed,
  ExecRequest,
  HostError,
  Internal,
  Invalid,
  Machine,
  Missing,
  Name,
  Port,
  PublicKeys,
  Reading,
  Setup,
  Size,
  Sizes,
  SshEndpoint,
  WrongState,
  Unsizable,
  timedOutExitCode,
} from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Duration, Schema } from "effect";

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
  port: Schema.optionalKey(Port),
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

export const MachineState = Machine.fields.state;

export type MachineState = typeof MachineState.Type;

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

const hooked = {
  hook: Schema.optionalKey(Schema.Struct({ timeoutSeconds: Size })),
};

export const Clone = Schema.Struct({
  taken: Schema.Array(Port),
  machine: MachineRef,
  copy: CopyRef,
  ...otherMachinesOnHost,
});

export type Clone = typeof Clone.Type;

export const Step = Schema.Union([
  Schema.TaggedStruct("make", {
    machine: MachineRef,
    source: Source,
    builder: Schema.optionalKey(
      Schema.Struct({ setup: Schema.optionalKey(Setup) })
    ),
    authorizedKeys: Schema.optionalKey(PublicKeys),
    taken: Schema.Array(Port),
    ...otherMachinesOnHost,
  }),
  Schema.TaggedStruct("start", {
    machine: MachineRef,
    ...otherMachinesOnHost,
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

export const defaultSetupTimeoutSeconds = 600;

export const Outcome = Schema.Struct({
  storage: Schema.optionalKey(Verified),
  buildStep: Schema.optionalKey(Schema.Literals(["preparation", "setup"])),
  handle: Schema.optionalKey(Handle),
  endpoint: Schema.optionalKey(SshEndpoint),
  hostKey: Schema.optionalKey(Schema.String),
  sizes: Schema.optionalKey(Sizes),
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

const Machines = Schema.Struct({ machines: Schema.Array(MachineRef) });

export const Adopted = Schema.Struct({
  ...identity,
  endpoint: Schema.optionalKey(SshEndpoint),
});

export type Adopted = typeof Adopted.Type;

export const Adoption = Schema.Struct({
  adopted: Schema.Array(Adopted),
  unresolved: Schema.Array(Name),
});

export type Adoption = typeof Adoption.Type;

const { id: _machine, ...command } = ExecRequest.fields;

export const ExecCommand = Schema.Struct({ machine: MachineRef, ...command });

export type ExecCommand = typeof ExecCommand.Type;

const read = { caller: Action.Anyone, readOnly: true } as const;

const write = { caller: Action.Anyone, readOnly: false } as const;

export const HostHttp = ActionHttp.make(
  [
    Action.make("readHost", {
      ...read,
      error: [Invalid] as const,
      description: "Read what the control plane needs to know of this host.",
      input: Schema.Struct({ sizes: Schema.optionalKey(Sizes) }),
      success: HostInfo,
    }),
    Action.make("checkRemoval", {
      ...read,
      error: [Invalid, TransferFailed] as const,
      description:
        "Check access to a shared copy before assigning its removal.",
      input: Verified,
      success: Schema.Null,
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
      description: "Read back the sizes the runtime holds for a machine.",
      input: Schema.Struct({ machine: MachineRef }),
      success: Sizes,
    }),
    Action.make("readCapacity", {
      ...read,
      error: [Invalid, Internal] as const,
      description:
        "Read this host's resources, counting the machines given and the ones booting.",
      input: Machines,
      success: Schema.Array(Reading),
    }),
    Action.make("adoptMachines", {
      ...write,
      error: [Invalid, Internal] as const,
      description:
        "Give a host that started the machines it holds, so it reaches each again, and answer what it holds of each it could resolve.",
      input: Machines,
      success: Adoption,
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
    Action.make("execMachine", {
      ...write,
      error: [Invalid, Missing, WrongState, Internal] as const,
      description: `Run a command in a running machine, once any step in its scope has ended, and answer its exit code and output. It runs as long as the request does, or until its timeout, which also bounds the runtime's attach: either ends the command and what it started in the guest, and a timeout answers exit code ${timedOutExitCode} with the output once the end has finished, which the host waits for at most ${Duration.format(endTimeout)} past it, with mayStillRun saying why when their end couldn't be confirmed, so they may still run. A stop or remove step on the machine first ends it so, before its hook and its runtime call, and it answers WrongState in the phase stopping or deleting. The command's environment can't set \`CLANKERBOX_EXEC\`, the host's mark of what it started. Nothing of it is kept.`,
      input: ExecCommand,
      success: Executed,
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
