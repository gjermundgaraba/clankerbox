import {
  endTimeout,
  Conflict,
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
  Sizing,
  SshEndpoint,
  TailnetStatus,
  WrongState,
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

export const CheckpointRef = Schema.Struct({ ...identity, ...Sizes.fields });

export type CheckpointRef = typeof CheckpointRef.Type;

export const MachineState = Machine.fields.state;

export type MachineState = typeof MachineState.Type;

export const Sighting = Schema.Struct({
  state: MachineState,
  reboot: Schema.optionalKey(Schema.String),
  why: Schema.optionalKey(Schema.String),
});

export type Sighting = typeof Sighting.Type;

const TailnetKey = Schema.RedactedFromValue(Schema.String);

const bootedUnderPin = { pin: Schema.optionalKey(Schema.String) };

export const Source = Schema.Union([
  Schema.TaggedStruct("base", {
    base: Schema.String,
    setup: Schema.optionalKey(Setup),
  }),
  Schema.TaggedStruct("checkpoint", {
    checkpoint: CheckpointRef,
    ...bootedUnderPin,
  }),
  Schema.TaggedStruct("machine", { machine: MachineRef, ...bootedUnderPin }),
]);

export type Source = typeof Source.Type;

const otherMachinesOnHost = { machines: Schema.Array(MachineRef) };

const keptCheckpoints = { keep: Schema.Array(Handle) };

const hooked = {
  hook: Schema.optionalKey(Schema.Struct({ timeoutSeconds: Size })),
};

export const Step = Schema.Union([
  Schema.TaggedStruct("make", {
    machine: MachineRef,
    source: Source,
    authorizedKeys: Schema.optionalKey(PublicKeys),
    tailnet: Schema.optionalKey(Schema.Literal(true)),
    join: Schema.optionalKey(
      Schema.Struct({ hostname: Schema.String, key: TailnetKey })
    ),
    taken: Schema.Array(Port),
    ...otherMachinesOnHost,
  }),
  Schema.TaggedStruct("start", {
    machine: MachineRef,
    ...keptCheckpoints,
    ...otherMachinesOnHost,
  }),
  Schema.TaggedStruct("stop", { machine: MachineRef, ...hooked }),
  Schema.TaggedStruct("remove", {
    machine: Ref,
    ...keptCheckpoints,
    ...hooked,
  }),
  Schema.TaggedStruct("resize", {
    machine: MachineRef,
    to: Sizing,
    ...otherMachinesOnHost,
  }),
  Schema.TaggedStruct("capture", {
    machine: MachineRef,
    checkpoint: CheckpointRef,
    ...bootedUnderPin,
  }),
  Schema.TaggedStruct("deleteCheckpoint", {
    checkpoint: Ref,
    unpublish: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("join", {
    machine: MachineRef,
    hostname: Schema.String,
    key: Schema.optionalKey(TailnetKey),
  }),
  Schema.TaggedStruct("publish", { checkpoint: CheckpointRef }),
  Schema.TaggedStruct("fetch", {
    checkpoint: CheckpointRef,
    from: Schema.String,
    build: Schema.String,
  }),
]);

export type Step = typeof Step.Type;

export const Scope = Schema.Struct({
  resource: Schema.Literals(["machine", "checkpoint"]),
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

export const Outcome = Schema.Struct({
  handle: Schema.optionalKey(Handle),
  endpoint: Schema.optionalKey(SshEndpoint),
  hostKey: Schema.optionalKey(Schema.String),
  sizes: Schema.optionalKey(Sizes),
  tailnet: Schema.optionalKey(TailnetStatus),
  prepared: Schema.optionalKey(Schema.Literal(true)),
  cleared: Schema.optionalKey(Schema.Literal(true)),
});

export type Outcome = typeof Outcome.Type;

export const Report = Schema.Struct({
  id: Schema.String,
  boot: Schema.String,
  status: Schema.Literals(["running", "done", "failed", "cancelled", "absent"]),
  outcome: Outcome,
  error: Schema.optionalKey(HostError),
});

export type Report = typeof Report.Type;

export const HostInfo = Schema.Struct({
  id: Schema.String,
  traits: RuntimeTraits,
  version: Schema.String,
  runtimeVersion: Schema.String,
  bases: Schema.Array(Schema.String),
  images: Schema.Record(Schema.String, Schema.String),
  boot: Schema.String,
  pin: Schema.optionalKey(Schema.String),
  joins: Schema.Boolean,
  builds: Schema.Boolean,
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
      success: HostInfo,
    }),
    Action.make("readMachines", {
      ...read,
      error: [Invalid, Internal] as const,
      description:
        "Read each machine's state from the runtime. A machine it couldn't read is unknown. `reboot` is on a machine whose runtime reports when it last booted again in place, while it ran: a mark its runtime changes at such a reboot. A runtime may also change it when it boots the machine for a start, as boat doesn't say whether a resume counts, so the control plane takes it afresh after each start that boots a machine. `why` is on a machine stopped or missing whose runtime says why, in its own words.",
      input: Schema.Struct({ machines: Schema.Array(Ref) }),
      success: Schema.Array(Schema.Struct({ name: Name, ...Sighting.fields })),
    }),
    Action.make("readSizes", {
      ...read,
      error: [Invalid, Missing, Internal] as const,
      description: "Read back the sizes the runtime holds for a machine.",
      input: Schema.Struct({ machine: MachineRef }),
      success: Sizing,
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
      description: `Run a command in a running machine, once any step in its scope has ended, while a capture of it or a fork from it runs beside it, and answer its exit code and output. It runs as long as the request does, or until its timeout, which also bounds the runtime's attach: either ends the command and what it started in the guest, and a timeout answers exit code ${timedOutExitCode} with the output once the end has finished, which the host waits for at most ${Duration.format(endTimeout)} past it, with mayStillRun saying why when their end couldn't be confirmed, so they may still run. A stop or remove step on the machine first ends it so, before its hook and its runtime call, and it answers WrongState in the phase stopping or deleting. The command's environment can't set \`CLANKERBOX_EXEC\`, the host's mark of what it started. Nothing of it is kept.`,
      input: ExecCommand,
      success: Executed,
    }),
  ],
  { prefix: "/host" }
);

/**
 * The status, with no body, a host answers each request with while it stops: one that comes then,
 * and, as Effect's HTTP server does, one the stop cuts.
 */
export const stoppingStatus = 503;

export const hostActionsByName = Action.byName(HostHttp.actions);

export type HostAction = keyof typeof hostActionsByName;
