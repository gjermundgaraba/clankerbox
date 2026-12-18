import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Duration, Schema } from "effect";

import {
  Busy,
  Capacity,
  Conflict,
  GuestUnavailable,
  Internal,
  Invalid,
  Missing,
  NotBuilt,
  NotFound,
  NotMade,
  NotOffered,
  TransferFailed,
  Unconfirmed,
  Unsizable,
  WrongState,
} from "./errors.ts";
import { Name, RequestId } from "./ids.ts";
import {
  CapacityReport,
  CreateRequest,
  Executed,
  ExecRequest,
  Host,
  ListFilter,
  Machine,
  MachineOperation,
  OperationResult,
  ResizeRequest,
  Snapshot,
  SnapshotOperation,
  SnapshotRequest,
  timedOutExitCode,
} from "./resources.ts";

/** How long the control plane waits on a host. */
export const readTimeout = Duration.seconds(10);

/** How long a client waits on the control plane, past `readTimeout`, so a silent host gets named. */
export const replyTimeout = Duration.seconds(15);

/**
 * How long a host takes, at most, past an exec's timeout, to end its command in the guest and
 * answer. The control plane waits up to `readTimeout` for a step under way on the machine, then the
 * timeout, this and `readTimeout` for its host's answer, and a client the timeout, this,
 * `readTimeout` for that step and `replyTimeout`, so each waits past the one it calls, but for an
 * exec its host holds behind a step, whose wait there none of them counts.
 */
export const endTimeout = Duration.seconds(15);

export const execWait = (
  timeoutSeconds: number | undefined
): Duration.Duration =>
  timeoutSeconds === undefined
    ? Duration.infinity
    : Duration.sum(
        Duration.seconds(timeoutSeconds),
        Duration.sum(endTimeout, readTimeout)
      );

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
        "Hold the read until the resource rests or is deleted, or that many seconds pass, and answer then.",
    })
  ),
};

const read = { caller: Action.Anyone, readOnly: true } as const;

const write = { caller: Action.Anyone, readOnly: false } as const;

const listing = [Invalid, Internal] as const;

const reading = [Invalid, NotFound, Internal] as const;

const changing = [...reading, Busy, Conflict, Unsizable] as const;
const machineId = Schema.Struct({ id: Name, requestId: RequestId });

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
        "Clone the current snapshot into a machine with a generated ID and prepare it. A failed create removes the VM and keeps the failure for inspection.",
      input: Schema.Struct({ ...CreateRequest.fields, requestId: RequestId }),
      success: MachineOperation,
    }),
    Action.make("startMachine", {
      ...write,
      error: changing,
      description:
        "Ask for a machine to run: start it, booting it fresh from its disk, and prepare it again, also when it runs already.",
      input: machineId,
      success: MachineOperation,
    }),
    Action.make("stopMachine", {
      ...write,
      error: changing,
      description:
        "Ask for a machine to stay stopped: a power-off that keeps its disk and ends its processes; a start boots it fresh. Competing lifecycle changes are refused as Busy.",
      input: machineId,
      success: MachineOperation,
    }),
    Action.make("resizeMachine", {
      ...write,
      error: changing,
      description:
        "Grow a machine without shrinking CPU, memory or disk. A running machine stops first, losing memory and processes, then starts again. A stopped machine stays stopped.",
      input: Schema.Struct({ ...ResizeRequest.fields, requestId: RequestId }),
      success: MachineOperation,
    }),
    Action.make("deleteMachine", {
      ...write,
      error: changing,
      description:
        "Delete the machine and its disk. A competing lifecycle change returns Busy.",
      input: machineId,
      success: MachineOperation,
    }),
    Action.make("execMachine", {
      ...write,
      error: [
        Invalid,
        NotFound,
        NotMade,
        Missing,
        GuestUnavailable,
        WrongState,
        Unconfirmed,
        Internal,
      ] as const,
      description: `Run a command in a running machine, as the user it names or root, with the environment given, and answer its exit code and output once it exits, whatever the code. It waits for a step under way on the machine before it begins. It runs as long as the request does: ending the request, or its timeout, ends the command and what it started in the guest, and a timeout answers exit code ${timedOutExitCode} with the output once the host's end has finished, which the host waits for at most ${Duration.format(endTimeout)} past it, with mayStillRun saying why when the host couldn't confirm they had ended, so they may still run. A stop or delete of the machine first ends it so, and it answers WrongState in the phase stopping or deleting, its message saying when the command may still run. Nothing of it is stored or logged. A host that isn't sent the command is Unavailable, so it didn't run, and one sent it that gives no answer the control plane can read is Unconfirmed, so it may have run.`,
      input: ExecRequest,
      success: Executed,
    }),
    Action.make("createSnapshot", {
      ...write,
      error: creating,
      description:
        "Build from an operator base or a named snapshot. Run optional setup on a private machine, then publish its stopped disk under the name only on success.",
      input: Schema.Struct({ ...SnapshotRequest.fields, requestId: RequestId }),
      success: SnapshotOperation,
    }),
    Action.make("lookupRequest", {
      ...read,
      error: reading,
      description:
        "Read the operation accepted for this request without repeating a machine change or snapshot build. A missing receipt does not prove nothing ran.",
      input: Schema.Struct({ requestId: RequestId }),
      success: OperationResult,
    }),
    Action.make("getOperation", {
      ...read,
      error: reading,
      description: "Read a machine change or snapshot build by operation ID.",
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

export type Answered<N extends keyof typeof actionsByName> =
  | (typeof actionsByName)[N]["error"][number]["Type"]
  | Action.Unavailable;

/** The errors `N` declares that a client passes on as they come: all but `Unconfirmed`. */
export type Declared<N extends keyof typeof actionsByName> = Exclude<
  (typeof actionsByName)[N]["error"][number],
  typeof Unconfirmed
>["Type"];
