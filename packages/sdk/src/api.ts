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
  Unconfirmed,
  Unsizable,
  WrongState,
} from "./errors.ts";
import { Name } from "./ids.ts";
import {
  Build,
  BuildRequest,
  CapacityReport,
  CreateRequest,
  Executed,
  ExecRequest,
  Host,
  keptBuilds,
  ListFilter,
  Machine,
  ResizeRequest,
  Template,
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

/** The longest a read of a machine or template may be held for it to rest. */
export const longestHold = Duration.seconds(5);

const ById = Schema.Struct({ id: Name });

const HeldRead = Schema.Struct({
  id: Name,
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
});

const read = { caller: Action.Anyone, readOnly: true } as const;

const write = { caller: Action.Anyone, readOnly: false } as const;

const listing = [Invalid, Internal] as const;

const reading = [Invalid, NotFound, Internal] as const;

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
      input: HeldRead,
      success: Machine,
    }),
    Action.make("createMachine", {
      ...write,
      error: [
        Invalid,
        Unsizable,
        Conflict,
        Internal,
        NotOffered,
        NotBuilt,
      ] as const,
      description:
        "Create a machine and prepare it: from a template's current build, or the build it pins, cloned on the host that built it at the build's sizes, or in the size class given, which takes at least the build's RAM and disk; or from a base its host's config names, in the size class given, on a host with room of the `runtime` it names. Only a host of that runtime takes a create from a base, and one with no room moves it to the next host of the same runtime, never to another. With `host`, only that host is tried, as if it were the only one, and NotOffered answers a host the control plane doesn't know. NotOffered answers a base no host of the runtime offers, and Unsizable a size class that no host of it offering the base offers, each saying why it passed over each host. A clone whose host can't be read is Unavailable, recording nothing. A create runs no setup: a template's build runs one. NotBuilt answers a template with no ready build, a build whose host no longer holds its copy, or a `host` other than the build's, saying to build the template again, there when `host` is given. A create that fails deletes the VM, again at each recheck while that delete fails, and keeps the row, failed, to say why. A template's clone is prepared as part of its create, so one whose preparation fails goes the same way; a base's preparation that fails keeps the machine.",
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
      error: reading,
      description:
        "Ask for a machine to stay stopped: a power-off that keeps its disk and ends its processes; a start boots it fresh. A start under way is cut short; a machine still being made is made first, and its create answers Superseded.",
      input: ById,
      success: Machine,
    }),
    Action.make("resizeMachine", {
      ...write,
      error: [Invalid, NotFound, NotMade, Unsizable, Internal] as const,
      description:
        "Move a machine to another size class: one its host's runtime offers, with at least the RAM and disk it has, and any vCPUs. A running machine is stopped, as a stop does, resized, then started again as a start does, needing room for its new RAM, unless a later request asked it to stay stopped, so its memory and processes are lost; one whose start finds no room, or whose resize fails part way, is left stopped and failed. Any other class is Unsizable, saying why: before anything is recorded where the machine is made and its host is known, and otherwise as the resize's error once its host decides. Its guest grows its filesystem into a larger disk at the next boot. It waits for a step under way, and the next step waits for it; a resize that fails part way keeps what the runtime gave.",
      input: ResizeRequest,
      success: Machine,
    }),
    Action.make("deleteMachine", {
      ...write,
      error: reading,
      description:
        "Delete a machine and everything native it owns, whatever it is doing, and answer its row as the delete recorded it, or null when the delete removed the row at once, as it does a failed create's.",
      input: ById,
      success: Schema.NullOr(Machine),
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
      description: `Run a command in a running machine, as the user it names or root, with the environment given, and answer its exit code and output once it exits, whatever the code. It waits for a step under way on the machine before it begins. It runs as long as the request does: ending the request, or its timeout, ends the command and what it started in the guest, and a timeout answers exit code ${timedOutExitCode} with the output once the host's end has finished, which the host waits for at most ${Duration.format(endTimeout)} past it, with mayStillRun saying why when the host couldn't confirm they had ended, so they may still run. A stop or delete of the machine first ends it so, and it answers WrongState in the phase stopping or deleting, its message saying when the command may still run. Nothing of it is stored or logged. A host that isn't sent the command is Unavailable, so it didn't run, and one sent it that gives no answer the control plane can read is Unconfirmed, so it may have run.`,
      input: ExecRequest,
      success: Executed,
    }),
    Action.make("buildTemplate", {
      ...write,
      error: [Invalid, Conflict, NotOffered, Unsizable, Internal] as const,
      description: `Build a template: make a private machine from its base on the \`runtime\` the build names, run its setup, stop it, copy its disk and delete the machine. Only a host of that runtime takes the build, one with no room moving it to the next host of the same runtime. Its copy stays on the host that built it, where each clone of it runs. Each build gives the base, the runtime and the size class, whose sizes the template then shows, and a setup without a timeout takes the host's. With \`host\`, only that host is tried, as if it were the only one, and NotOffered answers a host the control plane doesn't know. NotOffered answers a base no host of the runtime offers, and Unsizable a size class no host of it that offers the base offers, each saying why it passed over each host. The template's current build moves to this one only once its disk is ready, and it keeps its last ${keptBuilds} ready builds. Conflict refuses a build of a template whose build still runs.`,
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
      input: HeldRead,
      success: Template,
    }),
    Action.make("deleteTemplate", {
      ...write,
      error: [Invalid, NotFound, Conflict, Internal] as const,
      description:
        "Delete a template and its builds, once the creates that clone them are done, and answer null: the template is gone at once. Conflict refuses one whose build still runs. The machines cloned from it stay.",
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
