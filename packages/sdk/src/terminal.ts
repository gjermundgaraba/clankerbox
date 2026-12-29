import {
  FrameType,
  KEEPS_ATTACHMENT,
  parseFrame,
  StreamFramer,
} from "@gjermundgaraba/clankermux/proto";
import type * as Mux from "@gjermundgaraba/clankermux/proto";
import {
  Clock,
  Data,
  Effect,
  Exit,
  Schema,
  Scope,
  Semaphore,
  Sink,
  Stream,
} from "effect";

import type { HoldLost } from "./errors.ts";
import { argument } from "./guest-options.ts";
import { elapsedSinceNow } from "./holds.ts";
import { frameMetadata } from "./session-http.ts";
import { exchange, holds, InputBusy } from "./session.ts";
import type { Session } from "./session.ts";

export { session } from "./session.ts";

const maxFrame = 1_048_576;
const maxTail = 65_536;
const maxLine = 1024;

const user = Schema.optionalKey(argument.check(Schema.isNonEmpty()));
const uuid = Schema.String.check(Schema.isUUID());
const terminal = Schema.Struct({ id: uuid, user });
const access = Schema.Literals(["watch", "interact"]);

const run = Schema.Struct({
  argv: Schema.NonEmptyArray(argument),
  user,
  cwd: Schema.optionalKey(argument),
  env: Schema.optionalKey(Schema.Record(Schema.String, argument)),
});

const follow = Schema.Struct({
  after: Schema.Natural,
  timeoutMs: Schema.optionalKey(
    Schema.Natural.check(Schema.isLessThanOrEqualTo(300_000))
  ),
  maxBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxTail }))
  ),
});

const read = Schema.Struct({
  timeoutMs: Schema.optionalKey(follow.fields.timeoutMs.schema),
  stillMs: Schema.optionalKey(Schema.Natural),
});

const keys = Schema.Struct({ keys: Schema.NonEmptyArray(argument) });

export type Terminal = typeof terminal.Type;

const guestReason = Schema.Literals([
  "invalid",
  "user",
  "unavailable",
  "version",
]);

const validReason = Schema.is(guestReason);

const muxReason = Schema.Literals([
  "invalid_request",
  "limit_exceeded",
  "no_such_session",
  "not_running",
  "input_overflow",
  "cancelled",
  "internal",
  "read_only",
] satisfies Mux.ErrorCode[]);

/** An invalid request, a preparation timeout or a refusal from the guest or supervisor. */
export class TerminalFailure extends Data.TaggedError("TerminalFailure")<{
  readonly reason:
    | typeof guestReason.Type
    | typeof muxReason.Type
    | "prepare_timeout";
}> {}

const invalid = () => new TerminalFailure({ reason: "invalid" });

const validate = <A>(schema: Schema.Codec<A>, value: A) =>
  Effect.mapError(Schema.decodeEffect(schema)(value), invalid);

const encode = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));

const requestFrame = (metadata: unknown) =>
  frameMetadata(encode(metadata), 65_536);

const open = Effect.fnUntraced(function* (machine: Session, metadata: unknown) {
  const request = requestFrame(metadata);

  if (!request) {
    return yield* invalid();
  }

  const op = yield* machine.open("terminal", "interactive");

  return yield* exchange(op, request, (detail) =>
    validReason(detail) ? new TerminalFailure({ reason: detail }) : undefined
  );
});

type Exchange = Effect.Success<ReturnType<typeof open>>;

const decodeReply = Effect.fnUntraced(function* <A>(
  op: Exchange,
  bytes: Uint8Array,
  schema: Schema.Codec<A, unknown>
) {
  const json = yield* Effect.try({
    try: () => new TextDecoder("utf8", { fatal: true }).decode(bytes),
    catch: op.interrupted,
  });

  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(json).pipe(
    Effect.mapError(op.interrupted)
  );
});

const id = Schema.Literal(1);
const refusal = Schema.Struct({ id, code: muxReason, message: Schema.String });

const control = Effect.fnUntraced(function* <
  M extends
    | "run"
    | "inspect"
    | "wait"
    | "read"
    | "record"
    | "send"
    | "stop"
    | "follow",
  A,
>(
  machine: Session,
  account: string | undefined,
  method: M,
  params: Mux.Methods[M]["params"],
  result: Schema.Codec<A, Mux.Methods[M]["result"]>
) {
  const op = yield* open(machine, { user: account, method, params });
  yield* op.end;

  const chunks: Uint8Array[] = [];
  let size = 0;
  yield* Stream.runForEach(op.output, (chunk) => {
    size += chunk.length;

    if (size > maxFrame) {
      return op.interrupted();
    }

    chunks.push(chunk);

    return Effect.void;
  });

  const reply = Schema.Union([refusal, Schema.Struct({ id, result })], {
    mode: "oneOf",
  });

  const response = yield* decodeReply(op, Buffer.concat(chunks), reply);

  if ("code" in response) {
    return yield* new TerminalFailure({ reason: response.code });
  }

  return response.result;
}, Effect.scoped);

const runRequest = Effect.fnUntraced(function* (
  options: typeof run.Type,
  interactive: boolean
) {
  const { user: account, argv, ...params } = yield* validate(run, options);

  return {
    user: account,
    method: "run" as const,
    params: { ...params, argv: [...argv], interactive },
  };
});

const started = Schema.Struct({ session: uuid, log: Schema.String });

const prepared = Schema.Struct({ uid: Schema.Natural, session: uuid });

const preparation = Schema.Struct({ ...prepared.fields, log: Schema.String });

const processIdentity = Schema.Struct({
  boot: Schema.NonEmptyString,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  birth: Schema.NonEmptyString,
});

const readLine = Effect.fnUntraced(function* <A>(
  op: Exchange,
  schema: Schema.Codec<A>
) {
  let size = 0;

  const [chunks, rest] = yield* Stream.peel(
    op.output,
    Sink.takeUntil((chunk) => {
      size += chunk.length;

      return size > maxLine || chunk.includes(10);
    })
  );

  if (size > maxLine) {
    return yield* op.interrupted();
  }

  const bytes = Buffer.concat(chunks);

  if (bytes.indexOf(10) !== bytes.length - 1) {
    return yield* op.interrupted();
  }

  const value = yield* decodeReply(op, bytes, schema);

  return { value, confirmed: Stream.runForEach(rest, op.interrupted) };
});

export const prepareTerminal = Effect.fnUntraced(function* (
  machine: Session,
  options: typeof run.Type
) {
  const request = yield* runRequest(options, true);
  const { argv, cwd, env } = request.params;
  const target = requestFrame({ argv, env });

  if (!target || !requestFrame(request)) {
    return yield* invalid();
  }

  const op = yield* open(machine, { prepare: { user: request.user, cwd } });
  const { value, confirmed } = yield* readLine(op, preparation);

  return {
    ...value,
    dispatch: op
      .write(target)
      .pipe(Effect.andThen(op.end), Effect.andThen(confirmed)),
  };
});

const reference = (session: string, account: string | undefined): Terminal => ({
  id: session,
  ...(account === undefined ? {} : { user: account }),
});

class TerminalDispatchUnknown extends Data.TaggedError(
  "TerminalDispatchUnknown"
)<{
  readonly terminal: Terminal;
}> {}

const launchBudget = 120_000;

const runHeld = Effect.fnUntraced(function* (
  machine: Session,
  options: typeof run.Type
) {
  const elapsed = elapsedSinceNow(yield* Clock.Clock);
  const timeout = new TerminalFailure({ reason: "prepare_timeout" });

  const { session, log, dispatch } = yield* Effect.gen(function* () {
    const promote = yield* machine[holds].command;
    const target = yield* prepareTerminal(machine, options);
    yield* promote(target);

    return target;
  }).pipe(
    Effect.timeoutOrElse({ duration: launchBudget, orElse: () => timeout })
  );

  const remaining = launchBudget - elapsed();

  if (remaining <= 0) {
    return yield* timeout;
  }

  const ref = reference(session, options.user);

  yield* dispatch.pipe(
    Effect.timeout(remaining),
    Effect.mapError((error) =>
      error._tag === "TerminalFailure"
        ? error
        : new TerminalDispatchUnknown({ terminal: ref })
    )
  );

  return { ...ref, log };
}, Effect.scoped);

const runUnheld = Effect.fnUntraced(function* (
  machine: Session,
  options: typeof run.Type,
  interactive: boolean
) {
  const {
    user: account,
    method,
    params,
  } = yield* runRequest(options, interactive);

  const { session, log } = yield* control(
    machine,
    account,
    method,
    params,
    started
  );

  return { ...reference(session, account), log };
});

/**
 * Launch without a PTY or machine hold. Stdin is EOF; stdout and stderr share a log.
 * Save the result for followTerminal or stopTerminal. A lost reply doesn't rule out launch.
 */
export const runCommand = Effect.fn("Client.runCommand")(function* (
  machine: Session,
  options: typeof run.Type
) {
  return yield* runUnheld(machine, options, false);
});

/**
 * Launch a detached PTY once. By default no hold is taken and a lost reply can
 * leave a running command without a known ID.
 *
 * Set `keepAwake: true` to hold the running machine until the PTY leader exits,
 * even after disconnect. If you start a shell, the hold follows the shell, not its children.
 * A forced change can revoke the hold without cancelling the command.
 *
 * With a hold, inspect shows the launcher. A bad cwd or refused hold fails launch.
 * Success confirms dispatch, not exec: follow for diagnostics and exit 127 (not
 * found) or 126 (other exec failure). The program can also exit with those codes.
 * Use an executable or a shebang, or invoke `sh script` for bare shell text.
 * On `TerminalDispatchUnknown`, inspect or follow the error's `terminal`; don't rerun.
 */
export const runTerminal = Effect.fn("Client.runTerminal")(function* (
  machine: Session,
  options: typeof run.Type & { readonly keepAwake?: boolean }
) {
  const { keepAwake = false, ...command } = options;

  if (yield* validate(Schema.Boolean, keepAwake)) {
    return yield* runHeld(machine, command);
  }

  return yield* runUnheld(machine, command, true);
});

export const watchTerminal = Effect.fnUntraced(function* (
  machine: Session,
  target: typeof prepared.Type
) {
  const watch = yield* validate(prepared, target);
  const op = yield* open(machine, { watch });
  yield* op.end;

  const { value, confirmed } = yield* readLine(op, processIdentity);

  return { identity: value, exited: confirmed };
});

export const observeTerminal = Effect.fnUntraced(function* (
  machine: Session,
  identity: typeof processIdentity.Type
) {
  const observe = yield* validate(processIdentity, identity);
  const op = yield* open(machine, { observe });
  yield* op.end;

  yield* Stream.runForEach(op.output, op.interrupted);
});

const exit = Schema.Union(
  [
    Schema.Struct({ code: Schema.Int }),
    Schema.Struct({ signal: Schema.NonEmptyString }),
  ],
  { mode: "oneOf" }
);

const progress = Schema.Struct({
  data: Schema.Uint8ArrayFromBase64,
  start_offset: Schema.Natural,
  next_offset: Schema.Natural,
  exit: Schema.optionalKey(exit),
  incomplete: Schema.optionalKey(Schema.Boolean),
  unsaved: Schema.optionalKey(Schema.Boolean),
});

/** Wait for completion or timeout (default zero) and read the newest suffix, not a page. */
export const followTerminal = Effect.fn("Client.followTerminal")(function* (
  machine: Session,
  ref: Terminal,
  options: typeof follow.Type
) {
  const target = yield* validate(terminal, ref);
  const { after, maxBytes, timeoutMs } = yield* validate(follow, options);

  const {
    start_offset: start,
    next_offset: next,
    data,
    exit: status,
    incomplete,
    unsaved,
  } = yield* control(
    machine,
    target.user,
    "follow",
    {
      session: target.id,
      after,
      ...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
      ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
    },
    progress.check(
      Schema.makeFilter(
        (value) =>
          value.start_offset >= after &&
          value.next_offset - value.start_offset === value.data.length &&
          value.data.length <= (maxBytes ?? maxTail)
      )
    )
  );

  return {
    data,
    start,
    next,
    gap: start - after,
    ...(status ? { exit: status } : {}),
    incomplete: incomplete ?? false,
    unsaved: unsaved ?? false,
  };
});

const cursor = Schema.Struct({
  offset: Schema.Natural,
  marker: Schema.Natural,
});

const waited = Schema.Struct({
  reason: Schema.Literals(["exited", "quiet", "timeout"]),
  at: cursor,
});

const shown = Schema.Struct({
  text: Schema.String,
  cols: Schema.Natural,
  rows: Schema.Natural,
  offset: Schema.Natural,
  status: Schema.Literals(["running", "exited", "restored"]),
  truncated: Schema.optionalKey(Schema.Boolean),
});

const recorded = Schema.Struct({
  exit,
  offset: Schema.Natural,
  tail: Schema.Struct({
    text: Schema.String,
    start_offset: Schema.Natural,
    next_offset: Schema.Natural,
    complete: Schema.Boolean,
    truncated: Schema.optionalKey(Schema.Boolean),
  }),
});

const unlessGone = <A, E, R>(
  effect: Effect.Effect<A, E | TerminalFailure, R>
): Effect.Effect<A | undefined, E | TerminalFailure, R> =>
  Effect.catchIf(
    effect,
    (error) =>
      error instanceof TerminalFailure && error.reason === "no_such_session",
    () => Effect.undefined
  );

/**
 * Wait up to `timeoutMs` (default zero) for exit, or for no output for `stillMs`,
 * then read the terminal as plain text.
 * While it runs, `text` is the screen. After exit, `exit` is set and `text` is
 * the end of the log without escape sequences, not the last screen.
 */
export const readTerminal = Effect.fn("Client.readTerminal")(function* (
  machine: Session,
  ref: Terminal,
  options: typeof read.Type = {}
) {
  const target = yield* validate(terminal, ref);
  const { timeoutMs = 0, stillMs } = yield* validate(read, options);
  const session = { session: target.id };

  const ask = <M extends "wait" | "read" | "record", A>(
    method: M,
    params: Mux.Methods[M]["params"],
    result: Schema.Codec<A, Mux.Methods[M]["result"]>
  ) => control(machine, target.user, method, params, result);

  if (timeoutMs > 0) {
    yield* unlessGone(
      ask(
        "wait",
        {
          ...session,
          until: {
            exited: true,
            ...(stillMs === undefined ? {} : { quiet_ms: stillMs }),
          },
          timeout_ms: timeoutMs,
        },
        waited
      )
    );
  }

  const screen = yield* unlessGone(ask("read", session, shown));

  if (screen?.status === "running") {
    return { text: screen.text, truncated: screen.truncated ?? false };
  }

  const done = yield* ask("record", { ...session, after: 0 }, recorded);

  return {
    text: done.tail.text,
    truncated: done.tail.truncated ?? false,
    exit: done.exit,
  };
});

const sent = Schema.Struct({
  at: cursor,
});

/**
 * Send bytes as typed, with no implicit newline, or press named Clankermux keys
 * such as `enter`, `up` or `ctrl+c`, encoded for the program's current mode.
 */
export const sendTerminal = Effect.fn("Client.sendTerminal")(function* (
  machine: Session,
  ref: Terminal,
  input: Uint8Array | typeof keys.Type
) {
  const target = yield* validate(terminal, ref);

  const typed =
    input instanceof Uint8Array
      ? {
          data: yield* Effect.mapError(
            Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(input),
            invalid
          ),
        }
      : { keys: [...(yield* validate(keys, input)).keys] };

  yield* control(
    machine,
    target.user,
    "send",
    { session: target.id, ...typed },
    sent
  );
});

/** Request termination. Only a follow result with an exit confirms completion. */
export const stopTerminal = Effect.fn("Client.stopTerminal")(function* (
  machine: Session,
  ref: Terminal
) {
  const target = yield* validate(terminal, ref);
  yield* control(
    machine,
    target.user,
    "stop",
    { session: target.id },
    Schema.Struct({})
  );
});

const size = { cols: Schema.Natural, rows: Schema.Natural };

const program = {
  state: Schema.Literals(["idle", "working", "done", "blocked", "error"]),
  kind: Schema.optionalKey(Schema.String),
  app: Schema.optionalKey(Schema.String),
  msg: Schema.optionalKey(Schema.String),
};

const inspection: Schema.Codec<Mux.Session> = Schema.Struct({
  id: uuid,
  label: Schema.String,
  status: Schema.Literals(["running", "exited", "restored"]),
  argv: Schema.mutable(Schema.Array(Schema.String)),
  cwd: Schema.String,
  pid: Schema.optionalKey(Schema.Natural),
  ...size,
  title: Schema.String,
  pwd: Schema.String,
  on_exit: Schema.Literals(["keep", "remove"]),
  created_at: Schema.String,
  exited_at: Schema.optionalKey(Schema.String),
  exit: Schema.optionalKey(exit),
  offset: Schema.Natural,
  marker: Schema.Natural,
  attachments: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        channel: Schema.Natural,
        client: Schema.Struct({ name: Schema.String, version: Schema.String }),
        read_only: Schema.Boolean,
        viewport: Schema.optionalKey(Schema.Struct(size)),
        since: Schema.String,
        last_input: Schema.optionalKey(Schema.String),
      })
    )
  ),
  command: Schema.optionalKey(
    Schema.Struct({
      start: Schema.Natural,
      output: Schema.optionalKey(Schema.Natural),
      end: Schema.optionalKey(Schema.Natural),
      exit: Schema.optionalKey(Schema.Int),
    })
  ),
  program_status: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          ...program,
          title: Schema.optionalKey(Schema.String),
          progress: Schema.optionalKey(Schema.Natural),
          updated_at: Schema.String,
          seen: Schema.optionalKey(Schema.Boolean),
        })
      )
    )
  ),
  attention: Schema.optionalKey(
    Schema.Struct({ ...program, record: Schema.String })
  ),
  size: Schema.Struct({
    policy: Schema.Literals(["latest", "smallest", "fixed"]),
    owner: Schema.optionalKey(Schema.Natural),
  }),
});

/** A restored screen has no process. A running terminal may still be draining after its leader exits. */
export const inspectTerminal = Effect.fn("Client.inspectTerminal")(function* (
  machine: Session,
  ref: Terminal
) {
  const target = yield* validate(terminal, ref);

  return yield* control(
    machine,
    target.user,
    "inspect",
    { session: target.id },
    inspection.check(Schema.makeFilter((value) => value.id === target.id))
  );
});

const decodeChannelError = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ code: muxReason }))
);

const endsAttachment = Effect.fnUntraced(function* (frame: Mux.Frame) {
  const { type, channel } = frame.header;

  if (type === FrameType.Error && channel !== 0) {
    const { code } = yield* decodeChannelError(
      new TextDecoder().decode(frame.payload)
    );

    return !KEEPS_ATTACHMENT.includes(code);
  }

  return type === FrameType.Closed;
});

/** Exchange one complete Clankermux frame at a time, starting with the viewer's HELLO.
 * Each OPEN holds the machine until detach. Drain frames while writing.
 * Closing this scope or losing the hold detaches this viewer, not the PTY.
 */
export const attachTerminal = Effect.fn("Client.attachTerminal")(function* (
  machine: Session,
  ref: Terminal,
  mode: typeof access.Type
) {
  const target = yield* validate(terminal, ref);

  const op = yield* open(machine, {
    session: target.id,
    user: target.user,
    access: yield* validate(access, mode),
  });

  const viewer = yield* Scope.fork(yield* Effect.scope);
  const finished = Effect.raceFirst(op.ended, machine.closed);
  yield* Effect.forkScoped(
    Effect.andThen(finished, Scope.close(viewer, Exit.void))
  );

  let lost: HoldLost | undefined;
  let active: { channel: number; scope: Scope.Closeable } | undefined;

  const detach = Effect.fnUntraced(function* (scope: Scope.Closeable) {
    if (active?.scope === scope) {
      active = undefined;
    }

    yield* Scope.close(scope, Exit.void);
  });

  const observe = Effect.fnUntraced(function* (bytes: Uint8Array) {
    const frame = parseFrame(bytes, maxFrame);
    const current = active;

    if (
      current?.channel === frame.header.channel &&
      (yield* Effect.mapError(endsAttachment(frame), op.interrupted))
    ) {
      yield* detach(current.scope);
    }
  });

  const framer = new StreamFramer(maxFrame);

  const frames = op.output.pipe(
    Stream.mapEffect((bytes) =>
      Effect.try({ try: () => framer.feed(bytes), catch: op.interrupted })
    ),
    Stream.flattenIterable,
    Stream.tap(observe),
    Stream.mapError((error) => lost ?? error),
    Stream.onError(() => op.cancel)
  );

  const attach = Effect.fnUntraced(function* (
    frame: Uint8Array,
    channel: number,
    scope: Scope.Closeable
  ) {
    const hold = yield* machine[holds].viewer;

    if (scope.state._tag === "Closed") {
      return yield* op.interrupted();
    }

    yield* hold.check;
    active = { channel, scope };
    yield* hold.lost.pipe(
      Effect.catch((error) => {
        lost = error;

        return op.cancel;
      }),
      Effect.forkScoped
    );
    yield* op.write(frame);
  });

  const writer = yield* Semaphore.make(1);

  const write = Effect.fnUntraced(
    function* (frame: Uint8Array) {
      if (viewer.state._tag === "Closed" || lost) {
        return yield* op.interrupted();
      }

      const { header } = yield* Effect.try({
        try: () => parseFrame(frame, maxFrame),
        catch: invalid,
      });

      if (header.type !== FrameType.Open) {
        return yield* op.write(frame);
      }

      if (active) {
        return yield* invalid();
      }

      const scope = yield* Scope.fork(viewer);
      yield* attach(frame, header.channel, scope).pipe(
        Scope.provide(scope),
        Effect.onError(() =>
          active?.scope === scope
            ? Effect.andThen(op.cancel, detach(scope))
            : detach(scope)
        )
      );
    },
    writer.withPermitsIfAvailable(1),
    Effect.flatMap((option) =>
      Effect.fromOption(option, () => new InputBusy({ id: op.id }))
    ),
    Effect.mapError((error) => lost ?? error)
  );

  return { frames, write };
});
