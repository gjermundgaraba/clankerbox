import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Duration, Schema } from "effect";

import {
  Conflict,
  Internal,
  Invalid,
  Missing,
  NotBuilt,
  NotFound,
  NotMade,
  NotOffered,
  PinMismatch,
  Unconfirmed,
  Unsizable,
  WrongState,
} from "./errors.ts";
import { Name } from "./ids.ts";
import {
  Build,
  BuildRequest,
  CapacityReport,
  CaptureRequest,
  Checkpoint,
  CreateRequest,
  Executed,
  ExecRequest,
  ForkRequest,
  Host,
  keptBuilds,
  ListFilter,
  Machine,
  CallerName,
  Minted,
  MintRequest,
  StopRequest,
  ResizeRequest,
  RestoreRequest,
  Sizing,
  Template,
  timedOutExitCode,
  Token,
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

/**
 * How long the control plane waits on a host for an exec bounded by `timeoutSeconds`: the timeout,
 * `endTimeout` and `readTimeout`, which a client waits past by `replyTimeout`. Unbounded without one.
 */
export const execWait = (
  timeoutSeconds: number | undefined
): Duration.Duration =>
  timeoutSeconds === undefined
    ? Duration.infinity
    : Duration.sum(
        Duration.seconds(timeoutSeconds),
        Duration.sum(endTimeout, readTimeout)
      );

/** The longest a read of a machine may be held for it to rest. */
export const longestHold = Duration.seconds(5);

const ById = Schema.Struct({ id: Name });

const MachineRead = Schema.Struct({
  id: Name,
  holdSeconds: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({
        minimum: 1,
        maximum: Duration.toSeconds(longestHold),
      })
    )
  ),
});

const read = { caller: Action.Anyone, readOnly: true } as const;

const write = { caller: Action.Anyone, readOnly: false } as const;

const listing = [Invalid, Internal] as const;

const reading = [Invalid, NotFound, Internal] as const;

const making = [
  Invalid,
  NotFound,
  NotMade,
  Unsizable,
  Conflict,
  Internal,
] as const;

const creating = [...making, NotOffered] as const;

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
      description:
        "Read one machine. With `holdSeconds`, the read is held until the machine rests, is deleted or is made again, or that many seconds pass, and answers then.",
      input: MachineRead,
      success: Machine,
    }),
    Action.make("createMachine", {
      ...write,
      error: [...creating, NotBuilt] as const,
      description:
        "Create a machine on a host with room, and prepare it: from a template's current build, or the build it pins, cloned at the build's sizes, or at larger ones where its host's runtime gives a copy other sizes than its source's; or from a base, or an image reference where the host's runtime takes one, on the `runtime` it names. Only a host of that runtime takes a create from a base, and one with no room moves it to the next host of the same runtime, never to another; a clone runs on its build's runtime, as only its hosts hold a copy of the build. With `host`, only that host is tried, as if it were the only one, and NotOffered answers a host the control plane doesn't know. NotOffered answers a base no host of the runtime offers, and Unsizable sizes that no host of it offering the base, or holding a current copy of the template's build, gives, each saying why it passed over each host. A create runs no setup: a template's build runs one. NotBuilt answers a template with no ready build, or none a host that could take its clone holds a current copy of, saying why it passed over each host, and to build the template again, on `host` when given, where a host lacks a copy or holds an outdated one. A create that fails deletes the VM, again at each recheck while that delete fails, and keeps the row, failed, to say why. A template's clone is prepared as part of its create, so one whose preparation fails goes the same way; a base's preparation that fails keeps the machine.",
      input: CreateRequest,
      success: Machine,
    }),
    Action.make("startMachine", {
      ...write,
      error: reading,
      description:
        "Ask for a machine to run: start it, booting it fresh from its disk, and prepare it again, also when it runs already.",
      input: ById,
      success: Machine,
    }),
    Action.make("stopMachine", {
      ...write,
      error: [
        Invalid,
        NotFound,
        NotMade,
        Conflict,
        WrongState,
        PinMismatch,
        Internal,
      ] as const,
      description:
        "Ask for a machine to stay stopped: a power-off that keeps its disk and ends its processes; a start boots it fresh. A start under way is cut short; a machine still being made is made first, and its create answers Superseded. With `capture`, a checkpoint of that name is captured too, as captureCheckpoint would, as its host answers now, and a host that can't be read is Unavailable, recording nothing. Where its runtime copies a running or stopped machine, the stop comes first and the capture takes the stopped machine it leaves. Where it copies only a running machine, the running machine is captured first and the stop begins once the capture has ended, however it ended, and a machine that isn't running is refused before anything is recorded.",
      input: StopRequest,
      success: Machine,
    }),
    Action.make("resizeMachine", {
      ...write,
      error: [
        Invalid,
        NotFound,
        NotMade,
        WrongState,
        Unsizable,
        Internal,
      ] as const,
      description:
        "Give a machine other vCPUs, RAM or disk. Its runtime says what a running and what a stopped machine take of vCPUs and RAM: any; only larger ones, live on a running machine, needing room for its RAM as a start does; or none, so stop a running one or start a stopped one first where the other state takes a resize. Sizes past what its runtime gives a machine, or grows a running one to, are Unsizable, naming the limit, and a state its runtime takes no resize in WrongState: before anything is recorded where its host was read and the machine is at rest, and otherwise as the resize's error once its host decides. A disk only grows, and its guest grows its filesystem into it, at once on a machine resized while it runs and at the next boot otherwise. It waits for a step under way, and the next step waits for it; a resize that fails part way keeps what the runtime gave.",
      input: ResizeRequest,
      success: Machine,
    }),
    Action.make("deleteMachine", {
      ...write,
      error: reading,
      description:
        "Delete a machine and everything native it owns, whatever it is doing.",
      input: ById,
    }),
    Action.make("forkMachine", {
      ...write,
      error: [...making, WrongState, PinMismatch, NotOffered] as const,
      description:
        "Copy a machine to a new name, with its sizes or the ones given. A machine is copied running or stopped, or only running where its runtime copies no stopped machine, which the refusal says why, as a capture is, and a running one only when its VM booted under the runtime pin its host runs. A machine at rest that its host reads in another state is refused with WrongState, and a running one whose VM booted under another pin with PinMismatch, before anything is recorded. A copy lands on its source's host and requests the tailnet as its source does, so a fork of one that requests it, on a host that joins no machine to the tailnet, is NotOffered, recording nothing. A fork takes its host's runtime and its source's sizes as the host answers now, so one whose host can't be read is Unavailable, recording nothing; one still moving is recorded, and its host decides. Its copy's vCPUs and RAM follow its runtime: the source's or larger ones, grown live once the copy runs, as far as the runtime grows a running machine; any; or only the source's sizes, its disk's included. A disk otherwise only grows. A copy that fails deletes the new VM and keeps its row, failed, to say why. Every copy is of the source's disk, after its guest runs sync when it runs, booted fresh with none of its memory or processes, and the source runs or rests on untouched. Writes the guest synced before the call are in the copy; what it writes after may or may not be. A copy takes longer as the disk grows, more so where the runtime copies a whole disk rather than copy-on-write, as smolvm does for a stopped machine.",
      input: Schema.Struct({ ...ForkRequest.fields, ...Sizing.fields }),
      success: Machine,
    }),
    Action.make("restoreMachine", {
      ...write,
      error: [...making, PinMismatch, NotOffered] as const,
      description:
        "Create a machine from a checkpoint, with its sizes or the ones given. Only a ready checkpoint is restored: one whose capture still runs is NotMade, and one whose capture failed, or that is being deleted, NotFound, saying so and, of a failed one, why. A checkpoint is restored only under the runtime pin it was captured under, and one captured under another is refused with PinMismatch before anything is recorded. A restore of a checkpoint that requests the tailnet, on a host that joins no machine to it, is NotOffered, recording nothing. A restore's vCPUs and RAM follow its runtime, as a fork's do. A disk otherwise only grows. A restore that fails deletes the new VM and keeps its row, failed, to say why.",
      input: Schema.Struct({ ...RestoreRequest.fields, ...Sizing.fields }),
      success: Machine,
    }),
    Action.make("execMachine", {
      ...write,
      error: [
        Invalid,
        NotFound,
        NotMade,
        Missing,
        WrongState,
        Unconfirmed,
        Internal,
      ] as const,
      description: `Run a command in a running machine, as the user it names or root, with the environment given, and answer its exit code and output once it exits, whatever the code. It waits for a step under way on the machine before it begins, though not for a capture of it or a fork from it, which run beside it, save on smolvm, where smolvm holds it back while a capture saves the machine's RAM, and its timeout counts from then. It runs as long as the request does: ending the request, or its timeout, ends the command and what it started in the guest, and a timeout answers exit code ${timedOutExitCode} with the output once the host's end has finished, which the host waits for at most ${Duration.format(endTimeout)} past it, with mayStillRun saying why when the host couldn't confirm they had ended, so they may still run. A stop or delete of the machine first ends it so, and it answers WrongState in the phase stopping or deleting, its message saying when the command may still run. Nothing of it is stored or logged. A host that isn't sent the command is Unavailable, so it didn't run, and one sent it that gives no answer the control plane can read is Unconfirmed, so it may have run.`,
      input: ExecRequest,
      success: Executed,
    }),
    Action.make("listCheckpoints", {
      ...read,
      error: listing,
      description:
        "List every checkpoint, or those carrying every label given, in any phase, as getCheckpoint reads each: one capturing, ready, failed with its error, or deleting. Only a `ready` one can be restored.",
      input: ListFilter,
      success: Schema.Array(Checkpoint),
    }),
    Action.make("getCheckpoint", {
      ...read,
      error: reading,
      description: "Read one checkpoint.",
      input: ById,
      success: Checkpoint,
    }),
    Action.make("captureCheckpoint", {
      ...write,
      error: [
        Invalid,
        NotFound,
        Conflict,
        NotMade,
        WrongState,
        PinMismatch,
        Internal,
      ] as const,
      description:
        "Capture a checkpoint of a machine, a copy of its disk as a fork takes one. A machine is captured running or stopped, or only running where its runtime copies no stopped machine, and a running one only when its VM booted under the runtime pin its host runs. A machine at rest that its host reads in another state is refused with WrongState, and a running one whose VM booted under another runtime pin than its host runs with PinMismatch, before anything is recorded; one its host can't read, or that is still moving, is recorded, and a capture its host then refuses ends `failed`, its `error` saying why. One given `expiresAt` is deleted once that time has passed.",
      input: CaptureRequest,
      success: Checkpoint,
    }),
    Action.make("deleteCheckpoint", {
      ...write,
      error: reading,
      description:
        "Delete a checkpoint, once the restores that read it are done.",
      input: ById,
    }),
    Action.make("buildTemplate", {
      ...write,
      error: [Invalid, Conflict, NotOffered, Unsizable, Internal] as const,
      description: `Build a template: a machine made from its base on the \`runtime\` the build names, its setup run, then copied and deleted. Only a host of that runtime takes the build, one with no room moving it to the next host of the same runtime, and each clone of it runs on that runtime too. Each build gives the base, the runtime and the sizes, which the template then shows, and a setup without a timeout takes the host's. With \`host\`, only that host is tried, as if it were the only one, and NotOffered answers a host the control plane doesn't know. NotOffered answers a base no host of the runtime offers, and Unsizable sizes no host of it that offers the base gives, each saying why it passed over each host. The template's current build moves to this one only once its setup has run, and it keeps its last ${keptBuilds} ready builds. Conflict refuses a build of a template whose build still runs.`,
      input: BuildRequest,
      success: Build,
    }),
    Action.make("listTemplates", {
      ...read,
      error: listing,
      description: "List every template, with its builds.",
      success: Schema.Array(Template),
    }),
    Action.make("getTemplate", {
      ...read,
      error: reading,
      description: "Read one template, with its builds.",
      input: ById,
      success: Template,
    }),
    Action.make("deleteTemplate", {
      ...write,
      error: [Invalid, NotFound, Conflict, Internal] as const,
      description:
        "Delete a template and its builds, once the creates that clone them are done. Conflict refuses one whose build still runs. The machines cloned from it stay.",
      input: ById,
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
    Action.make("listTokens", {
      ...read,
      error: listing,
      description:
        "List every token the control plane has minted, revoked ones and those a revoked token minted included, oldest first, never a token itself. A control plane whose config doesn't set tokens answers Invalid.",
      success: Schema.Array(Token),
    }),
    Action.make("mintToken", {
      ...write,
      error: [Invalid, Conflict, Internal] as const,
      description:
        "Mint a token for a named caller, which the control plane takes from its next request, and answer it once: only its hash is kept. The new token may mint, list and revoke tokens, as every token may. Conflict answers a name a token has, or had before it was revoked. A control plane whose config doesn't set tokens answers Invalid.",
      input: MintRequest,
      success: Minted,
    }),
    Action.make("revokeToken", {
      ...write,
      error: [Invalid, NotFound, Internal] as const,
      description:
        "Revoke a token, so the control plane refuses it from the next request, and answer its row. The row stays, so listTokens shows it and what it minted, which stay taken until revoked too. Revoking a revoked token answers it as it was. A control plane whose config doesn't set tokens answers Invalid.",
      input: Schema.Struct({ name: CallerName }),
      success: Token,
    }),
  ],
  { prefix: "/api" }
);

export const actionsByName = Action.byName(Http.actions);

/**
 * What the control plane may fail `N` with: the errors `N` declares, and the built-in
 * `Action.Unavailable`.
 */
export type Answered<N extends keyof typeof actionsByName> =
  | (typeof actionsByName)[N]["error"][number]["Type"]
  | Action.Unavailable;

/** The errors `N` declares that a client passes on as they come: all but `Unconfirmed`. */
export type Declared<N extends keyof typeof actionsByName> = Exclude<
  (typeof actionsByName)[N]["error"][number],
  typeof Unconfirmed
>["Type"];
