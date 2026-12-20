import { Effect, Match, Predicate, Record, Schema } from "effect";

import { Size } from "./sizes.ts";

const where = {
  requestId: Schema.optionalKey(Schema.String),
  operationId: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  made: Schema.optionalKey(Schema.String),
};

export type Where = {
  readonly [K in keyof typeof where]?: string | undefined;
};

/**
 * The request is malformed, or a config or script file couldn't be read or doesn't hold what it
 * should: then `file` names it.
 */
export class Invalid extends Schema.TaggedError<
  Invalid,
  { readonly brand: unique symbol }
>()(
  "Invalid",
  {
    message: Schema.String,
    ...where,
    file: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 400 }
) {}

/**
 * The resource doesn't exist, or the machine is kept only to say why its create
 * failed, which the message gives with that error, or is being deleted. A `delete` that meets it
 * is done.
 */
export class NotFound extends Schema.TaggedError<
  NotFound,
  { readonly brand: unique symbol }
>()("NotFound", { message: Schema.String, ...where }, { httpApiStatus: 404 }) {}

/** The name is taken, the request ID is bound to different input, or the machine changed during a check. */
export class Conflict extends Schema.TaggedError<
  Conflict,
  { readonly brand: unique symbol }
>()(
  "Conflict",
  {
    message: Schema.String,
    recorded: Schema.optionalKey(Schema.Literal(true)),
    ...where,
  },
  { httpApiStatus: 409 }
) {}

/** The SDK can no longer confirm uninterrupted ownership of a machine hold. */
export class HoldLost extends Schema.TaggedError<
  HoldLost,
  { readonly brand: unique symbol }
>()("HoldLost", { message: Schema.String, ...where }, { httpApiStatus: 409 }) {}

/** An idle-only start found no settled idle stop. Read the machine to check for a concurrent start. */
export class NotIdle extends Schema.TaggedError<
  NotIdle,
  { readonly brand: unique symbol }
>()("NotIdle", { message: Schema.String, ...where }, { httpApiStatus: 409 }) {}

/** What the operator asked a machine to be. */
export const Desired = Schema.Literals(["running", "stopped", "deleted"]);

export type Desired = typeof Desired.Type;

/** Nothing queued. Follow the blocking `operationId` or inspect the machine before trying a fresh request ID. */
export class Busy extends Schema.TaggedError<
  Busy,
  { readonly brand: unique symbol }
>()(
  "Busy",
  {
    message: Schema.String,
    ...where,
    next: Schema.optionalKey(Schema.Literals(["follow", "inspect"])),
  },
  { httpApiStatus: 409 }
) {}

/** Nothing queued. Wait for release or explicitly force the change with a fresh request ID. */
export class Held extends Schema.TaggedError<
  Held,
  { readonly brand: unique symbol }
>()(
  "Held",
  {
    message: Schema.String,
    ...where,
    next: Schema.Literal("releaseOrForce"),
  },
  { httpApiStatus: 409 }
) {}

/** The control plane couldn't verify the machine. Nothing queued, even with force. */
export class CheckFailed extends Schema.TaggedError<
  CheckFailed,
  { readonly brand: unique symbol }
>()(
  "CheckFailed",
  { message: Schema.String, ...where },
  { httpApiStatus: 409 }
) {}

/** No host offers `base`. */
export class NotOffered extends Schema.TaggedError<
  NotOffered,
  { readonly brand: unique symbol }
>()(
  "NotOffered",
  { message: Schema.String, ...where, base: Schema.String },
  { httpApiStatus: 412 }
) {}

/** No snapshot under this name is available to clone. */
export class NotBuilt extends Schema.TaggedError<
  NotBuilt,
  { readonly brand: unique symbol }
>()(
  "NotBuilt",
  { message: Schema.String, ...where, snapshot: Schema.String },
  { httpApiStatus: 412 }
) {}

export const EndpointMode = Schema.Literals(["tcp", "http"]);

export class PublishingDisabled extends Schema.TaggedError<
  PublishingDisabled,
  { readonly brand: unique symbol }
>()(
  "PublishingDisabled",
  { message: Schema.String, mode: EndpointMode, ...where },
  { httpApiStatus: 412 }
) {}

/** No TCP port remains above the last assignment. Extend the range upward; unpublishing never frees a port. */
export class PortsExhausted extends Schema.TaggedError<
  PortsExhausted,
  { readonly brand: unique symbol }
>()(
  "PortsExhausted",
  { message: Schema.String, ...where },
  { httpApiStatus: 409 }
) {}

export class BindFailed extends Schema.TaggedError<
  BindFailed,
  { readonly brand: unique symbol }
>()(
  "BindFailed",
  { message: Schema.String, port: Schema.Int, ...where },
  { httpApiStatus: 409 }
) {}

/** The create or preparation of `machine` is still running. */
export class NotMade extends Schema.TaggedError<
  NotMade,
  { readonly brand: unique symbol }
>()(
  "NotMade",
  {
    message: Schema.String,
    ...where,
    machine: Schema.String,
  },
  { httpApiStatus: 412 }
) {}

/**
 * The runtime no longer has what the request needs, which it names: `machine`, which can then only
 * be deleted, or `copy`, the build disk a create asked for.
 */
export class Missing extends Schema.TaggedError<
  Missing,
  { readonly brand: unique symbol }
>()(
  "Missing",
  {
    message: Schema.String,
    ...where,
    machine: Schema.optionalKey(Schema.String),
    copy: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 412 }
) {}

/** `machine` is in `state`, which the action doesn't act from. */
export class WrongState extends Schema.TaggedError<
  WrongState,
  { readonly brand: unique symbol }
>()(
  "WrongState",
  {
    message: Schema.String,
    ...where,
    machine: Schema.String,
    state: Schema.String,
  },
  { httpApiStatus: 412 }
) {}

/**
 * The runtime can't give the requested sizes, such as a disk below the base's or below the
 * machine's, or a running machine's vCPUs or RAM below what it has.
 */
export class Unsizable extends Schema.TaggedError<
  Unsizable,
  { readonly brand: unique symbol }
>()(
  "Unsizable",
  { message: Schema.String, ...where },
  { httpApiStatus: 422 }
) {}

export const ScriptFailure = Schema.TaggedUnion({
  refused: {},
  deadline: { timeoutSeconds: Size },
  exit: { status: Schema.Int },
  inputsLost: {},
  unconfirmed: {},
});

export type ScriptFailure = typeof ScriptFailure.Type;

/** A guest script failed. Build failures never include the script or its output. */
export class ScriptFailed extends Schema.TaggedError<
  ScriptFailed,
  { readonly brand: unique symbol }
>()(
  "ScriptFailed",
  {
    message: Schema.String,
    ...where,
    script: Schema.String,
    reason: Schema.optionalKey(ScriptFailure),
  },
  { httpApiStatus: 422 }
) {}

export const scriptFailed = (
  script: string,
  reason: ScriptFailure
): ScriptFailed =>
  new ScriptFailed({
    script,
    reason,
    message: Match.value(reason).pipe(
      Match.tagsExhaustive({
        refused: () => `${script}: command not dispatched`,
        deadline: ({ timeoutSeconds }) =>
          `${script}: deadline of ${timeoutSeconds}s exceeded`,
        exit: ({ status }) =>
          `${script}: launcher exited with status ${status}`,
        inputsLost: () => `${script}: environment lost before dispatch`,
        unconfirmed: () => `${script}: execution could not be confirmed`,
      })
    ),
  });

const guestGuidance = {
  identity: "guest identity mismatch; check the VM assigned to this machine",
  version:
    "incompatible guest version; use a host release that supports this guest, without downgrading",
  transport: "cannot reach the guest; restore runtime access",
  "not-ready":
    "guest is not ready; check startup and free disk space for the update before retrying explicitly",
};

/** The host could not verify the guest. This does not mean the disk is missing. */
export class GuestUnavailable extends Schema.TaggedError<
  GuestUnavailable,
  { readonly brand: unique symbol }
>()(
  "GuestUnavailable",
  {
    reason: Schema.Literals(["identity", "version", "transport", "not-ready"]),
    message: Schema.String.pipe(
      Schema.withConstructorDefault(Effect.succeed(""))
    ),
    ...where,
  },
  { httpApiStatus: 412 }
) {
  override readonly message = guestGuidance[this.reason];
}

export class TransferFailed extends Schema.TaggedError<
  TransferFailed,
  { readonly brand: unique symbol }
>()(
  "TransferFailed",
  {
    message: Schema.String,
    reason: Schema.Literals([
      "access",
      "incompatible",
      "space",
      "interrupted",
      "integrity",
    ]),
    ...where,
  },
  { httpApiStatus: 422 }
) {}

/** A full host may free up. A terminal failure needs a fresh request ID. */
export class Capacity extends Schema.TaggedError<
  Capacity,
  { readonly brand: unique symbol }
>()(
  "Capacity",
  {
    message: Schema.String,
    terminal: Schema.optionalKey(Schema.Literal(true)),
    ...where,
  },
  { httpApiStatus: 503 }
) {}

/**
 * No usable reply, or a wait that ended with the request saved. Retry only if
 * `readOnly`: the control plane may have recorded a mutation or the host may have
 * updated a guest. A refusal before sending or recording anything (`Action.Unavailable`)
 * is safe to retry. After a mutation, follow `operationId` if present. Otherwise
 * look up `requestId`: a missing receipt doesn't rule out later delivery.
 */
export class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()(
  "Unavailable",
  {
    message: Schema.String,
    readOnly: Schema.Boolean,
    ...where,
  },
  { httpApiStatus: 503 }
) {}

/**
 * The control plane couldn't confirm a session open or terminal hold promotion.
 * The SDK reports this as `Unavailable` with `readOnly: false`.
 */
export class Unconfirmed extends Schema.TaggedError<
  Unconfirmed,
  { readonly brand: unique symbol }
>()("Unconfirmed", { message: Schema.String }, { httpApiStatus: 503 }) {}

export class Internal extends Schema.TaggedError<
  Internal,
  { readonly brand: unique symbol }
>()("Internal", { message: Schema.String, ...where }, { httpApiStatus: 500 }) {}

export const hostErrors = [
  Invalid,
  NotFound,
  Conflict,
  NotOffered,
  NotBuilt,
  NotMade,
  Missing,
  WrongState,
  Unsizable,
  ScriptFailed,
  GuestUnavailable,
  Capacity,
  TransferFailed,
  Unavailable,
  Internal,
] as const;

export const HostError = Schema.Union(hostErrors);

export type HostError = typeof HostError.Type;

/** A recorded refusal. Only Busy can name an operation, and it belongs to the blocker. */
export const MachineRefusal = Schema.Union([
  Busy,
  Held,
  CheckFailed,
  HoldLost,
  NotIdle,
  Conflict,
  NotFound,
  Unsizable,
]);

export type MachineRefusal = typeof MachineRefusal.Type;

export const clankerboxErrors = [
  ...hostErrors,
  PublishingDisabled,
  PortsExhausted,
  BindFailed,
  Busy,
  Held,
  CheckFailed,
  HoldLost,
  NotIdle,
] as const;

/**
 * What a client's call fails with: what the control plane answers or the client discovers waiting. Each carries, where known: `action`, which the client sets; `id`, the resource the
 * error is about, which the control plane sets on `NotFound` and `Conflict` and the client sets to
 * the call's subject otherwise; and `made`, the generated machine ID on a failure while waiting for a recorded create.
 */
export const ClankerboxError = Schema.Union(clankerboxErrors);

export type ClankerboxError = typeof ClankerboxError.Type;

const encodeError = Schema.encodeSync(ClankerboxError);

const decodeError = Schema.decodeSync(ClankerboxError);

/** Apply the caller's context, preserving the resource ID the error is about. */
export function located<E extends ClankerboxError>(error: E, at: Where): E;
export function located(error: ClankerboxError, at: Where): ClankerboxError {
  return decodeError({
    ...encodeError(error),
    ...Record.filter<string, string | undefined>(
      { ...at, id: error.id ?? at.id },
      Predicate.isNotUndefined
    ),
  });
}

/**
 * Whether the same call may succeed later: a full host may free up, and a read that got no reply
 * may get one.
 */
export const retryable = (error: ClankerboxError): boolean =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      Invalid: () => false,
      NotFound: () => false,
      Conflict: () => false,
      Busy: () => false,
      Held: () => false,
      CheckFailed: () => false,
      HoldLost: () => false,
      NotIdle: () => false,
      NotOffered: () => false,
      NotBuilt: () => false,
      NotMade: () => false,
      PublishingDisabled: () => false,
      PortsExhausted: () => false,
      BindFailed: () => false,
      Missing: () => false,
      WrongState: () => false,
      Unsizable: () => false,
      ScriptFailed: () => false,
      GuestUnavailable: () => false,
      TransferFailed: () => false,
      Capacity: ({ terminal }) => terminal !== true,
      Unavailable: ({ readOnly }) => readOnly,
      Internal: () => false,
    })
  );
