import { Result, Schema } from "effect";

import { Desired, HostError } from "./errors.ts";
import { HostId, Name, RequestId, RuntimeName } from "./ids.ts";
import { isBareIPAddress } from "./reach.ts";
import { Size, Sizes } from "./sizes.ts";

/**
 * The user a machine with an SSH login is logged in as: the user a host's preparation creates, or a
 * base ships, for whom the host installs the operator's keys; never root.
 */
export const loginUser = "admin";

export const maxLabels = 16;

const maxLabelLength = 63;

const recordKeyedBy = <V extends Schema.Top>(
  key: Schema.Codec<string>,
  keyIs: string,
  value: V
) => {
  const refusal = Schema.decodeUnknownResult(key);

  return Schema.Record(Schema.String, value).check(
    Schema.makeFilter((record: Readonly<Record<string, V["Type"]>>) => {
      for (const name of Object.keys(record)) {
        const refused = refusal(name);

        if (Result.isFailure(refused)) {
          return `${JSON.stringify(name)} isn't a ${keyIs}: ${refused.failure.message}`;
        }
      }

      return true;
    })
  );
};

/**
 * What a caller tags a machine with, to find it again: at most `maxLabels` pairs,
 * each key a name and each value at most 63 characters. Set when the resource is made, and never
 * changed after.
 */
export const Labels = recordKeyedBy(
  Name,
  "label key",
  Schema.String.check(Schema.isMaxLength(maxLabelLength))
).check(
  Schema.makeFilter(
    (labels: Readonly<Record<string, string>>) =>
      Object.keys(labels).length <= maxLabels || `at most ${maxLabels} labels`
  )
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
 * machine and it can only be deleted. `waiting` is no rest: the
 * control plane can't read the machine's host, so it tells nothing of a request, which stays saved
 * and acts when it can, and a wait reads on through it as through an outage. `creating` makes the machine
 * from a snapshot, and a machine whose create fails is deleted, its row kept `failed` to say
 * why. `starting` starts the machine, also when it runs already, and prepares it.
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

export const IpAddress = Schema.String.check(
  Schema.makeFilter(
    (address: string) => isBareIPAddress(address) || "an IP address"
  )
);

export const SshEndpoint = Schema.Struct({
  host: IpAddress,
  port: Port,
});

export type SshEndpoint = typeof SshEndpoint.Type;

export const SshLogin = Schema.Struct({
  user: Schema.String,
  ...SshEndpoint.fields,
});

export type SshLogin = typeof SshLogin.Type;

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
 * - `stopped`: a machine asked to run that its runtime stopped, its memory and processes gone. The
 *   control plane doesn't start it again: it rests `failed`, its `error` a `WrongState` saying so,
 *   until a request asks it to run, and a start boots it cold.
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

/**
 * `state` is what the runtime reports: `missing` when it doesn't have the machine, and `unknown` when it couldn't be read. `desired` is
 * what the last request asked for, `phase` what the control plane is doing about it, and `error`
 * why the last step failed, until the next request. A request takes the row out of rest in the
 * write that records it, so a resting `phase` read after a request has seen it. `runtime` names the runtime it was made on. `hostKey`,
 * `<type> <base64>`, is on a machine once preparation has read one from its sshd. `ssh` is the login sshd answers: it is only
 * on a machine with a `hostKey` and an endpoint, while it runs, or while its host can't be read
 * (`state` `unknown`) and it was last read running and is asked to run still.
 * `boots` counts the cold boots the machine ran in that the
 * control plane knows of: its first, each start that booted it from stopped, and each read that
 * found it running while asked to stay stopped. No runtime reports a reboot in place, or a stop and
 * start it made by itself between two reads, so an unchanged count doesn't prove the machine's
 * memory and processes survived.
 * `unasked` is the last change no request asked for, kept until another replaces it.
 */
export const Machine = Schema.Struct({
  id: Name,
  runtime: RuntimeName,
  createdAt: Schema.DateTimeUtcFromString,
  platform: Platform,
  origin: Origin,
  ...labelled,
  ...Sizes.fields,
  state: Schema.Literals(["running", "stopped", "missing", "unknown"]),
  desired: Desired,
  phase: Phase,
  error: Schema.optionalKey(HostError),
  boots: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unasked: Schema.optionalKey(Unasked),
  ssh: Schema.optionalKey(SshLogin),
  hostKey: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Machine" });

export type Machine = typeof Machine.Type;

/** A create that failed and was undone: its row stays until a delete. */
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
    "setup",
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
  command: Schema.Literals(["create", "start", "stop", "resize", "delete"]),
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

/**
 * The prefix a minted token starts with, by the hop it is for: `caller` for a control plane's
 * callers, `host` for the control plane calling a host. It lets a person or a secret scanner tell a
 * token from the SHA-256 it is kept as, and one hop's token from the other's. The prefix is part
 * of the token, and of what is hashed.
 */
export const tokenPrefix = { caller: "cbx_", host: "cbxh_" } as const;

export type TokenKind = keyof typeof tokenPrefix;

const mintedToken = /^(?<prefix>cbxh?_)[0-9a-f]{64}$/u;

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
    : `the name ${name} isn't ${callerNameRule}`;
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

const publicKeyLine =
  /^(?:ssh|ecdsa|sk)-[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,3}(?: .*)?$/u;

const blankLine = /^\s*$/u;

/**
 * Public keys, as `.pub` files hold them: each line that isn't blank is `<type> <base64>
 * [comment]`, the type an OpenSSH key's, its certificate's or a hardware key's, and at least one
 * line is. Anything else, a private key included, is refused.
 */
export const PublicKeys = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const lines = text.split("\n").filter((line) => !blankLine.test(line));

    return (
      (lines.length > 0 && lines.every((line) => publicKeyLine.test(line))) ||
      "each line that isn't blank is a public key, <type> <base64> [comment], as a .pub file holds it"
    );
  })
);

/** Nothing logs the script: it can carry secrets. */
export const Setup = Schema.Struct({
  script: Schema.String,
  timeoutSeconds: Schema.optionalKey(Size),
});

export type Setup = typeof Setup.Type;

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
  setup: Schema.optionalKey(Setup),
});

export type SnapshotRequest = typeof SnapshotRequest.Type;

export const CreateRequest = Schema.Struct({
  requestId: Schema.optionalKey(RequestId),
  snapshot: Name,
  ...Sizes.fields,
  ...labelled,
});

export type CreateRequest = typeof CreateRequest.Type;

const ArgumentText = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      !text.includes("\0") ||
      "holds no NUL byte, which no program's argument or environment can carry"
  )
);

const command = {
  argv: Schema.NonEmptyArray(ArgumentText),
  user: Schema.optionalKey(ArgumentText.check(Schema.isNonEmpty())),
  env: Schema.optionalKey(
    recordKeyedBy(
      Schema.String.check(
        Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
          message: "it is a letter or '_', then letters, digits and '_'",
        })
      ),
      "variable's name",
      ArgumentText
    )
  ),
  timeoutSeconds: Schema.optionalKey(Size),
};

export const ExecMetadata = Schema.Struct({
  ...command,
  cwd: Schema.optionalKey(ArgumentText),
}).check(
  Schema.makeFilter(({ env }) => !env || !Object.hasOwn(env, "CLANKERBOX_EXEC"))
);

/**
 * A command run in a running machine as `user`, root when it is left out, with `env` set for it,
 * `stdin`, which is text, written whole, and ended with exit code 124 after `timeoutSeconds`.
 * Nothing logs or stores `env` or `stdin`: they can carry secrets. A canceled or timed-out request
 * asks the host to end the command in the guest. Arguments, `user` and `env` values cannot hold
 * a NUL byte. Each `env` key is a variable's name; the host reserves `CLANKERBOX_EXEC`.
 */
export const ExecRequest = Schema.Struct({
  id: Name,
  ...command,
  stdin: Schema.optionalKey(Schema.String),
});

export type ExecRequest = typeof ExecRequest.Type;

/** How many characters of a command's output `Executed` keeps, the last ones. */
export const outputLimit = 65_536;

/** The exit code a command ended for running past its `timeoutSeconds` answers, as `timeout(1)`. */
export const timedOutExitCode = 124;

/**
 * `output` is stdout and stderr together, as they arrived, cut to the last `outputLimit`
 * characters, and `truncated` when that dropped any. A runtime that fails to run the command answers
 * its own exit code, with its message in `output`. `mayStillRun` comes only with a timeout's 124,
 * when the host couldn't confirm that the command and what it started had ended in the guest, and
 * says why: some of it may still run there.
 */
export const Executed = Schema.Struct({
  exitCode: Schema.Int,
  output: Schema.String,
  truncated: Schema.Boolean,
  mayStillRun: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Executed" });

export type Executed = typeof Executed.Type;

export const ResizeRequest = Schema.Struct({
  requestId: Schema.optionalKey(RequestId),
  id: Name,
  ...Sizes.fields,
});

export type ResizeRequest = typeof ResizeRequest.Type;
