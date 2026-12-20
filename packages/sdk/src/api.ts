import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Duration, Schema } from "effect";

import {
  BindFailed,
  Busy,
  Capacity,
  CheckFailed,
  Conflict,
  EndpointMode,
  Held,
  HoldLost,
  Internal,
  Invalid,
  MachineRefusal,
  NotIdle,
  NotBuilt,
  NotFound,
  NotMade,
  NotOffered,
  PortsExhausted,
  PublishingDisabled,
  TransferFailed,
  Unconfirmed,
  Unsizable,
} from "./errors.ts";
import { Name, RequestId } from "./ids.ts";
import {
  CapacityReport,
  CreateRequest,
  Endpoint,
  EndpointId,
  Hooks,
  Host,
  ListedEndpoint,
  ListFilter,
  Machine,
  MachineOperation,
  OperationEnv,
  OperationResult,
  Port,
  ResizeRequest,
  SavedHooks,
  Snapshot,
  SnapshotOperation,
  SnapshotRequest,
  StartupEnv,
} from "./resources.ts";

/** How long the control plane waits on a host. */
export const readTimeout = Duration.seconds(10);

/** How long a client waits on the control plane, past `readTimeout`, so a silent host gets named. */
export const replyTimeout = Duration.seconds(15);

/** Allow this long for the guest to end an unfinished command. */
export const endTimeout = Duration.seconds(15);

/** The longest a read of a machine or snapshot operation may be held for it to rest. */
export const longestHold = Duration.seconds(5);

const ById = Schema.Struct({ id: Name });

const held = {
  holdSeconds: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({
        minimum: 1,
        maximum: Duration.toSeconds(longestHold),
      })
    ).annotate({
      description:
        "Wait up to this many seconds for completion or deletion before checking the host if needed.",
    })
  ),
};

const read = { caller: Action.Anyone, readOnly: true } as const;

const write = { caller: Action.Anyone, readOnly: false } as const;

const listing = [Invalid, Internal] as const;

const reading = [Invalid, NotFound, Internal] as const;

const changing = [...reading, Busy, Conflict, Unsizable] as const;
const machineId = { id: Name, requestId: RequestId };

const starting = Schema.Struct({
  ...machineId,
  env: Schema.optionalKey(StartupEnv),
});

const holdId = Schema.String.check(Schema.isUUID());
const heldMachine = Schema.Struct({ id: Name, holdId });
const lifetimeSeconds = Schema.Int.check(Schema.isGreaterThan(0));

const checked = [...changing, Held, CheckFailed] as const;

const leaving = Schema.Struct({
  force: ResizeRequest.fields.force,
  ...machineId,
  env: Schema.optionalKey(OperationEnv),
});

const creating = [
  Capacity,
  TransferFailed,
  Invalid,
  Unsizable,
  Conflict,
  Internal,
  NotOffered,
  NotBuilt,
  NotFound,
] as const;

export const Http = ActionHttp.make(
  [
    Action.make("listMachines", {
      ...read,
      error: listing,
      description: "List every machine, or those carrying every label given.",
      input: ListFilter,
      success: Schema.Array(Machine),
    }),
    Action.make("getMachine", {
      ...read,
      error: reading,
      description: "Read one machine.",
      input: Schema.Struct({ id: Name, ...held }),
      success: Machine,
    }),
    Action.make("createMachine", {
      ...write,
      error: [...creating, Busy] as const,
      description:
        "Clone the current snapshot and prepare the machine. Failed preparation removes the VM. Failed project startup leaves the machine available for repair.",
      input: Schema.Struct({ ...CreateRequest.fields, requestId: RequestId }),
      success: MachineOperation,
    }),
    Action.make("publishEndpoint", {
      ...write,
      error: [
        ...reading,
        NotMade,
        PublishingDisabled,
        PortsExhausted,
        BindFailed,
      ] as const,
      description:
        "Make a guest loopback port public. Secure the service first: anyone who can reach this address can connect, even after the service changes.",
      input: Schema.Struct({ id: Name, guestPort: Port, mode: EndpointMode }),
      success: Endpoint,
    }),
    Action.make("listEndpoints", {
      ...read,
      error: listing,
      description:
        "List a machine's public addresses and disabled publications.",
      input: ById,
      success: Schema.Array(ListedEndpoint),
    }),
    Action.make("unpublishEndpoint", {
      ...write,
      error: listing,
      description:
        "Remove a public address by endpoint ID and disconnect its visitors. An absent endpoint is already removed.",
      input: Schema.Struct({ endpointId: EndpointId }),
      success: Schema.Null,
    }),
    Action.make("holdMachine", {
      ...write,
      error: [...reading, Busy] as const,
      description:
        "Reserve use without waking. Use withMachine to wake and renew through a block of work.",
      input: Schema.Struct({
        id: Name,
        viewer: Schema.optionalKey(Schema.Boolean),
      }),
      success: Schema.Struct({
        holdId,
        lifetimeSeconds,
        idleStopped: Schema.optionalKey(Schema.Literal(true)),
      }),
    }),
    Action.make("promoteTerminalHold", {
      ...write,
      error: [...reading, Busy, HoldLost, Unconfirmed] as const,
      description:
        "Transfer a live reservation to a verified terminal process until it exits.",
      input: Schema.Struct({
        ...heldMachine.fields,
        uid: Schema.Natural.check(Schema.isLessThanOrEqualTo(4_294_967_295)),
        session: Schema.String.check(Schema.isUUID()),
      }),
      success: Schema.Null,
    }),
    Action.make("renewHold", {
      ...write,
      error: [...listing, HoldLost] as const,
      description: "Extend this hold only if it is still live.",
      input: heldMachine,
      success: Schema.Struct({ lifetimeSeconds }),
    }),
    Action.make("releaseHold", {
      ...write,
      error: listing,
      description: "Release this hold. An absent hold is already released.",
      input: heldMachine,
      success: Schema.Null,
    }),
    Action.make("startMachine", {
      ...write,
      error: [...changing, HoldLost, NotIdle] as const,
      description:
        "Start the machine if stopped. Joining a running machine does not repeat project startup.",
      input: Schema.Struct({
        ...starting.fields,
        holdId: Schema.optionalKey(holdId),
        idleOnly: Schema.optionalKey(Schema.Literal(true)),
      }),
      success: MachineOperation,
    }),
    Action.make("retryMachine", {
      ...write,
      error: changing,
      description:
        "Resume project startup from the failed command on a running machine. Does nothing if already ready.",
      input: starting,
      success: MachineOperation,
    }),
    Action.make("stopMachine", {
      ...write,
      error: checked,
      description:
        "Stop the machine and keep its disk. If running, try this boot’s beforeStop command first. Processes may or may not survive a stop and start. Force overrides holds, never a competing change.",
      input: leaving,
      success: MachineOperation,
    }),
    Action.make("resizeMachine", {
      ...write,
      error: checked,
      description:
        "Grow a machine without shrinking CPU, memory or disk. Equal sizes leave the machine untouched. Force overrides holds only. To grow, a running machine tries beforeStop, stops, then starts again. Processes may be lost. A stopped machine stays stopped.",
      input: Schema.Struct({ ...ResizeRequest.fields, requestId: RequestId }),
      success: MachineOperation,
    }),
    Action.make("deleteMachine", {
      ...write,
      error: [...changing, Held] as const,
      description:
        "Delete the machine and its disk. If running, try this boot’s beforeDelete command first. Forced deletion destroys the working disk even if someone is using it.",
      input: leaving,
      success: MachineOperation,
    }),
    Action.make("createSnapshot", {
      ...write,
      error: creating,
      description:
        "Build from an operator base or a named snapshot. On a private machine, run build then beforeSnapshot, skipping omitted steps. Publish its stopped disk under the name only on success.",
      input: Schema.Struct({ ...SnapshotRequest.fields, requestId: RequestId }),
      success: SnapshotOperation,
    }),
    Action.make("saveHooks", {
      ...write,
      error: [Invalid, Conflict, Internal] as const,
      description:
        "Replace a named set of commands for future boots. Management callers can read them. Never include secrets. Startup runs initialize once, then start and ready each boot. Shutdown commands are best effort.",
      input: Schema.Struct({ ...Hooks.fields, requestId: RequestId }),
      success: SavedHooks,
    }),
    Action.make("getHooks", {
      ...read,
      error: reading,
      description: "Read the current commands for a hook set by name.",
      input: ById,
      success: Hooks,
    }),
    Action.make("lookupRequest", {
      ...read,
      error: reading,
      description:
        "Read an operation, hook save or lifecycle refusal without repeating the request. A missing receipt does not prove nothing ran.",
      input: Schema.Struct({ requestId: RequestId }),
      success: Schema.Union([
        OperationResult,
        SavedHooks,
        Schema.Struct({ refused: MachineRefusal }),
      ]),
    }),
    Action.make("getOperation", {
      ...read,
      error: reading,
      description:
        "Read saved progress or a result by operation ID. A held read checks any host still needed and may return Unavailable.",
      input: Schema.Struct({ id: Schema.String, ...held }),
      success: OperationResult,
    }),
    Action.make("listSnapshots", {
      ...read,
      error: listing,
      description: "List snapshots, including first builds in progress.",
      success: Schema.Array(Snapshot),
    }),
    Action.make("getSnapshot", {
      ...read,
      error: reading,
      description: "Read a snapshot by name.",
      input: ById,
      success: Snapshot,
    }),
    Action.make("deleteSnapshot", {
      ...write,
      error: reading,
      description:
        "Free the name immediately and prevent any build in progress from publishing. Existing machines and child snapshots remain.",
      input: ById,
      success: Schema.Null,
    }),
    Action.make("listHosts", {
      ...read,
      error: listing,
      description: "List the hosts, for an operator: what each reports.",
      success: Schema.Array(Host),
    }),
    Action.make("getCapacity", {
      ...read,
      error: listing,
      description:
        "Read each host's resources, how much of each is in use, and their limits, for an operator. A machine whose state can't be read leaves the rows that count it unread; a host that can't be read is named.",
      success: CapacityReport,
    }),
  ],
  { prefix: "/api" }
);

export const actionsByName = Action.byName(Http.actions);

export type Declared<N extends keyof typeof actionsByName> =
  (typeof actionsByName)[N]["error"][number]["Type"];

export type Answered<N extends keyof typeof actionsByName> =
  | Declared<N>
  | Action.Unavailable;
