import { Result, Schema } from "effect";

import { Desired, HostError, ScriptFailure } from "./errors.ts";
import { argument, maxExecOptionsBytes, variable } from "./guest-options.ts";
import { HostId, Name, RequestId, RuntimeName } from "./ids.ts";
import { Size, Sizes } from "./sizes.ts";

export const maxLabels = 16;

const maxLabelLength = 63;

const decodeLabelKey = Schema.decodeUnknownResult(Name);

/**
 * What a caller tags a machine with, to find it again: at most `maxLabels` pairs,
 * each key a name and each value at most 63 characters. Set when the resource is made, and never
 * changed after.
 */
export const Labels = Schema.Record(
  Schema.String,
  Schema.String.check(Schema.isMaxLength(maxLabelLength))
).check(
  Schema.makeFilter((labels: Readonly<Record<string, string>>) => {
    const keys = Object.keys(labels);

    for (const key of keys) {
      const decoded = decodeLabelKey(key);

      if (Result.isFailure(decoded)) {
        return `${JSON.stringify(key)} isn't a label key: ${decoded.failure.message}`;
      }
    }

    return keys.length <= maxLabels || `at most ${maxLabels} labels`;
  })
);

export type Labels = typeof Labels.Type;

const labelled = { labels: Schema.optionalKey(Labels) };

/** `labels` that each resource listed must carry, with those values. */
export const ListFilter = Schema.Struct(labelled);

export type ListFilter = typeof ListFilter.Type;

export const labelledWith = (
  labels: Labels | undefined,
  wanted: Labels | undefined
): boolean =>
  wanted === undefined ||
  Object.entries(wanted).every(([key, value]) => labels?.[key] === value);

/**
 * What the control plane is doing about a machine. A client waits for a rest:
 * `settled`, at rest with what was asked; `failed`, after a step failed or its runtime stopped a
 * machine asked to run (`Machine.unasked`). An idle stop on boat leaves the disk
 * intact. Start the same machine to keep its disk. `lost` means the runtime no longer has the
 * machine and it can only be deleted. `waiting` means the control plane doesn't
 * know the machine's power state, even if the host answers. Follow the saved
 * operation to learn the request's outcome. `creating` makes the machine
 * from a snapshot. A failed make is undone (see `isUndone`). A failure after a successful
 * make can leave the machine running. `starting` covers VM startup, preparation and project startup.
 */
export const Phase = Schema.Literals([
  "observing",
  "waiting",
  "creating",
  "starting",
  "stopping",
  "resizing",
  "deleting",
  "settled",
  "failed",
  "lost",
]);

export type Phase = typeof Phase.Type;

/** Where a client's wait ends. */
export const isResting = (phase: Phase): boolean =>
  phase === "settled" || phase === "failed" || phase === "lost";

export const Port = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 })
);

export const EndpointId = Schema.String.check(Schema.isUUID());

const endpoint = { id: Name, endpointId: EndpointId, guestPort: Port };

const tcp = { ...endpoint, mode: Schema.Literal("tcp"), port: Port };
const http = { ...endpoint, mode: Schema.Literal("http") };

/** A public address for a guest loopback port. Visitor authentication is up to the guest service. */
export const Endpoint = Schema.Union([
  Schema.Struct({ ...tcp, host: Schema.NonEmptyString }),
  Schema.Struct({ ...http, url: Schema.NonEmptyString }),
]);

export type Endpoint = typeof Endpoint.Type;

/** Disabling a listener hides its addresses but keeps the publications and their reserved ports. */
export const ListedEndpoint = Schema.Union([
  ...Endpoint.members,
  Schema.Struct({ ...tcp, disabled: Schema.Literal(true) }),
  Schema.Struct({ ...http, disabled: Schema.Literal(true) }),
]);

export type ListedEndpoint = typeof ListedEndpoint.Type;

const decodeAddress = Schema.decodeUnknownResult(Schema.IpAddressFromString);

export const IpAddress = Schema.String.check(
  Schema.makeFilter(
    (address: string) =>
      Result.isSuccess(decodeAddress(address)) || "an IP address"
  )
);

export const Platform = Schema.Literals(["linux", "macos"]);

export type Platform = typeof Platform.Type;

const base = { type: Schema.Literal("base"), name: Schema.String };

const parent = Schema.Struct({ type: Schema.Literal("snapshot"), name: Name });

/** The name used at creation, even if it has since moved or disappeared. */
export const Origin = Schema.Union([Schema.Struct(base), parent]);

export type Origin = typeof Origin.Type;

/**
 * A change to a machine that no request asked for, as a read of its runtime found it. A stop is
 * asked for, so it is never one.
 * - `stopped`: the runtime stopped a machine asked to run. It rests `failed` with `WrongState`.
 *   The control plane won't start it again without a request.
 * - `started`: one asked to stay stopped that runs, which the control plane stops again.
 * - `lost`: one its runtime no longer has, which can only be deleted.
 *
 * `at` is the read that found it, so the change came at or before it.
 */
export const Unasked = Schema.Struct({
  what: Schema.Literals(["stopped", "started", "lost"]),
  at: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "Unasked" });

export type Unasked = typeof Unasked.Type;

export const startupHooks = ["initialize", "start", "ready"] as const;

export const StartupHook = Schema.Literals(startupHooks);

export type StartupHook = typeof StartupHook.Type;

/**
 * Project startup, independent of VM state. Pending names the next or active command.
 * A notReady machine can still be used for repairs. Ready records startup success, not ongoing health.
 */
export const Startup = Schema.TaggedUnion({
  pending: { hook: StartupHook },
  notReady: { hook: StartupHook, reason: ScriptFailure },
  ready: {},
});

export type Startup = typeof Startup.Type;

/**
 * `state` is what the runtime reports: `missing` when it doesn't have the machine, and `unknown` when it couldn't be read. `desired` is
 * what the last request asked for, `phase` what the control plane is doing about it, and `error`
 * why the last step failed, until the next request. A request takes the row out of rest in the
 * write that records it, so a resting `phase` read after a request has seen it. `runtime` names the runtime it was made on.
 * `boots` counts the first start, successful starts from stopped and unexpected starts
 * the control plane observes. A stop can preserve memory, and a reboot between reads can
 * go unnoticed. The count can't tell you whether a process survived.
 * `hooks` names the set chosen at creation, not the commands selected for this boot.
 * `unasked` is the last change no request asked for, kept until another replaces it.
 */
export const Machine = Schema.Struct({
  id: Name,
  runtime: RuntimeName,
  createdAt: Schema.DateTimeUtcFromString,
  platform: Platform,
  origin: Origin,
  hooks: Schema.optionalKey(Name),
  startup: Schema.optionalKey(Startup),
  ...labelled,
  ...Sizes.fields,
  state: Schema.Literals(["running", "stopped", "missing", "unknown"]),
  desired: Desired,
  phase: Phase,
  error: Schema.optionalKey(HostError),
  boots: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unasked: Schema.optionalKey(Unasked),
}).annotate({ identifier: "Machine" });

export type Machine = typeof Machine.Type;

/**
 * A create that failed and was undone. By default the machine record expires one day
 * after undo unless deleted sooner. `getOperation` returns the saved outcome for
 * seven days after completion.
 */
export const isUndone = ({
  phase,
  state,
  desired,
}: Pick<Machine, "phase" | "state" | "desired">): boolean =>
  phase === "failed" && state === "missing" && desired !== "deleted";

/**
 * The state as people read it: `running` at rest, `running (failed)` where it is but not at rest,
 * and `stopped, wants running (starting)` on the way.
 */
export const stateLabel = ({ state, desired, phase }: Machine): string => {
  if (phase === "settled") {
    return state;
  }

  return state === desired
    ? `${state} (${phase})`
    : `${state}, wants ${desired} (${phase})`;
};

export const SnapshotInfo = Schema.Struct({
  createdAt: Schema.DateTimeUtcFromString,
  platform: Platform,
  origin: Origin,
  ...Sizes.fields,
}).annotate({ identifier: "SnapshotInfo" });

export type SnapshotInfo = typeof SnapshotInfo.Type;

/** Clones use `current` until the operation named by `building` publishes. */
export const Snapshot = Schema.Struct({
  name: Name,
  current: Schema.optionalKey(SnapshotInfo),
  building: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Snapshot" });

export type Snapshot = typeof Snapshot.Type;

/** Bytes transferred in the current phase. */
export const Transfer = Schema.Struct({
  phase: Schema.Literals(["upload", "verify", "download"]),
  done: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type Transfer = typeof Transfer.Type;

export const buildSteps = ["build", "beforeSnapshot"] as const;

export type BuildStep = (typeof buildSteps)[number];

/** Follow by ID, independent of later changes to the name. Publication need not wait for cleanup. */
export const SnapshotOperation = Schema.Struct({
  id: Schema.String,
  name: Name,
  createdAt: Schema.DateTimeUtcFromString,
  transfer: Schema.optionalKey(Transfer),
  status: Schema.Literals(["building", "published", "failed"]),
  step: Schema.Literals([
    "make",
    "preparation",
    ...buildSteps,
    "stop",
    "save",
    "publish",
  ]),
  error: Schema.optionalKey(HostError),
  cleanupPending: Schema.Boolean,
}).annotate({ identifier: "SnapshotOperation" });

export type SnapshotOperation = typeof SnapshotOperation.Type;

/** The command’s progress or its saved result, not a live read. Use getMachine for its current state. */
export const MachineOperation = Schema.Struct({
  id: Schema.String,
  command: Schema.Literals([
    "create",
    "start",
    "retry",
    "stop",
    "resize",
    "delete",
  ]),
  machine: Machine,
  transfer: Schema.optionalKey(Transfer),
  status: Schema.Literals(["pending", "succeeded", "failed"]),
  error: Schema.optionalKey(HostError),
}).annotate({ identifier: "MachineOperation" });

export type MachineOperation = typeof MachineOperation.Type;

export const OperationResult = Schema.Union([
  SnapshotOperation,
  MachineOperation,
]);

export type OperationResult = typeof OperationResult.Type;

/**
 * An operator's view of a host: `up` with what it reported, `draining` when placement passes it
 * over, `unreachable` with why, or `incompatible`, one that answers but of another release or in
 * another contract, with why, which the control plane uses for nothing. `runtime` names what it
 * drives, and `runtimeVersion` is that runtime's own version.
 */
export const Host = Schema.Struct({
  id: HostId,
  state: Schema.Literals(["up", "draining", "unreachable", "incompatible"]),
  runtime: Schema.optionalKey(RuntimeName),
  version: Schema.optionalKey(Schema.String),
  runtimeVersion: Schema.optionalKey(Schema.String),
  bases: Schema.Array(Schema.String),
  platform: Schema.optionalKey(Platform),
  problem: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Host" });

export type Host = typeof Host.Type;

const callerNameRule =
  "letters, digits, '.', '_' or '-', at most 64, not starting with '.', '_' or '-'";

/** Hash the entire token, including its prefix. */
export const tokenPrefix = { caller: "cbx_", host: "cbxj_" } as const;

export type TokenKind = keyof typeof tokenPrefix;

const mintedToken = /^(?<prefix>cbxj?_)[0-9a-f]{64}$/u;

/** What `text` is by its form: a token of either hop, a SHA-256 in hex, or none of these. */
export const secretKind = (text: string): TokenKind | "hash" | undefined => {
  const prefix = mintedToken.exec(text)?.groups?.["prefix"];

  if (prefix !== undefined) {
    return prefix === tokenPrefix.host ? "host" : "caller";
  }

  return /^[0-9a-f]{64}$/u.test(text) ? "hash" : undefined;
};

export const callerNameRefusal = (name: string): string | undefined => {
  const held = secretKind(name);

  if (held !== undefined) {
    return `${name.slice(0, 8)}… is ${held === "hash" ? "a SHA-256" : "a token"}, not a name: give the caller's name, and token add mints its token`;
  }

  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name)
    ? undefined
    : `the caller name isn't ${callerNameRule}`;
};

/** A resource a host counts, named by its runtime, such as `cpu`, `memoryMiB` or `runningVms`. */
export const ResourceName = Schema.String.check(
  Schema.isPattern(/^[a-z][A-Za-z0-9]{0,31}$/u)
);

const usageFields = {
  host: HostId,
  resource: ResourceName,
  limit: Schema.optionalKey(Schema.Int),
};

/**
 * A resource of a host and how much of it is in use, counted as a refusal counts it, so it
 * needn't match the host's own machines. When a machine the sum counts couldn't be read, the
 * sum would be a guess, so the row names those machines instead.
 *
 * `cpu` and `memoryMiB` are what the host's running machines were given; a runtime may count more,
 * such as `runningVms`, Apple's two VMs per Mac.
 * `limit` is there only where the host refuses an action that would pass it.
 */
export const Usage = Schema.Union([
  Schema.Struct({ ...usageFields, used: Schema.Int }),
  Schema.Struct({ ...usageFields, unread: Schema.Array(Name) }),
]).annotate({ identifier: "Usage" });

export type Usage = typeof Usage.Type;

/** A host that reported no usage: `unreachable` when it didn't answer, or `incompatible`, and why. */
export const Unreported = Schema.Struct({
  host: HostId,
  state: Schema.Literals(["unreachable", "incompatible"]),
  problem: Schema.String,
}).annotate({ identifier: "Unreported" });

export type Unreported = typeof Unreported.Type;

export const CapacityReport = Schema.Struct({
  usage: Schema.Array(Usage),
  unreported: Schema.Array(Unreported),
}).annotate({ identifier: "CapacityReport" });

export type CapacityReport = typeof CapacityReport.Type;

const { host: _host, ...readingFields } = usageFields;

export const Reading = Schema.Union([
  Schema.Struct({ ...readingFields, used: Schema.Int }),
  Schema.Struct({ ...readingFields, unread: Schema.Array(Name) }),
]);

export type Reading = typeof Reading.Type;

export const HookCommand = Schema.Struct({
  argv: Schema.TupleWithRest(
    Schema.Tuple([argument.check(Schema.isNonEmpty())]),
    [argument]
  ).check(
    Schema.makeFilter(
      (argv) =>
        new TextEncoder().encode(JSON.stringify({ argv })).byteLength <=
          maxExecOptionsBytes || "guest command options exceed 4 MiB"
    )
  ),
  timeoutSeconds: Size,
});

const command = Schema.optionalKey(HookCommand);

/** Management callers can read these commands. Never include secrets. */
export const HookCommands = Schema.Struct({
  initialize: command,
  start: command,
  ready: command,
  beforeStop: command,
  beforeDelete: command,
});

export type HookCommands = typeof HookCommands.Type;

export const Hooks = Schema.Struct({ name: Name, ...HookCommands.fields });

export type Hooks = typeof Hooks.Type;

/** Acknowledges the save, even if another edit has since replaced it. */
export const SavedHooks = Schema.Struct({ savedHooks: Name });

export type SavedHooks = typeof SavedHooks.Type;

const isEnvironment = Schema.is(Schema.Record(Schema.String, argument));

/** Passed only to the scripts or hooks for this operation. */
export const OperationEnv = Schema.declare(
  (env): env is Readonly<Record<string, string>> =>
    isEnvironment(env) &&
    (Object.getPrototypeOf(env) === null ||
      Object.getPrototypeOf(env) === Object.prototype) &&
    Object.keys(env).every(
      (name) =>
        name !== "CLANKERBOX_ROOT" &&
        name !== "CLANKERBOX_EXEC" &&
        variable.test(name)
    ),
  {
    message:
      "expected environment names and Unicode string values without NUL; CLANKERBOX_EXEC and CLANKERBOX_ROOT are reserved",
  }
);

export type OperationEnv = typeof OperationEnv.Type;

/** Script text, not a file name. Defaults to 600 seconds for this script alone. */
export const BuildScript = Schema.Struct({
  script: argument,
  timeoutSeconds: Schema.optionalKey(Size),
});

export type BuildScript = typeof BuildScript.Type;

export const Builder = Schema.Struct({
  build: Schema.optionalKey(BuildScript),
  beforeSnapshot: Schema.optionalKey(BuildScript),
  env: Schema.optionalKey(OperationEnv),
});

export type Builder = typeof Builder.Type;

export const SnapshotSource = Schema.Union([
  Schema.Struct({ ...base, platform: Platform }),
  parent,
]);

export type SnapshotSource = typeof SnapshotSource.Type;

export const SnapshotRequest = Schema.Struct({
  requestId: Schema.optionalKey(RequestId),
  name: Name,
  source: SnapshotSource,
  ...Sizes.fields,
  ...Builder.fields,
});

export type SnapshotRequest = typeof SnapshotRequest.Type;

export const StartupEnv = OperationEnv.check(
  Schema.makeFilter(
    (env) =>
      !Object.hasOwn(env, "CLANKERMUX_SOCKET") ||
      "CLANKERMUX_SOCKET is reserved for project startup"
  )
);

export const CreateRequest = Schema.Struct({
  env: Schema.optionalKey(StartupEnv),
  requestId: Schema.optionalKey(RequestId),
  snapshot: Name,
  hooks: Schema.optionalKey(Name),
  ...Sizes.fields,
  ...labelled,
});

export type CreateRequest = typeof CreateRequest.Type;

export const ResizeRequest = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  requestId: Schema.optionalKey(RequestId),
  id: Name,
  env: Schema.optionalKey(StartupEnv),
  ...Sizes.fields,
});

export type ResizeRequest = typeof ResizeRequest.Type;
