import {
  endTimeout,
  GuestUnavailable,
  Internal,
  ScriptFailed,
} from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect, Exit, Option, Stream } from "effect";
import type { Scope } from "effect";
import { Hex } from "effect/encoding";

import { lastLines, timeoutFail } from "./runtime.ts";
import type { Execution, Target, RuntimeError } from "./runtime.ts";

export type GuestError = RuntimeError | GuestUnavailable;

export interface Invocation {
  readonly argv: readonly [string, ...string[]];
  readonly stdin?: string | undefined;
}

export type Launcher =
  | (Invocation & {
      readonly mark: string;
      readonly leaving: boolean;
      readonly beforeDispatch: Effect.Effect<void>;
    })
  | { readonly end: string };

export interface GuestRuntime {
  readonly exec: (
    machine: Target,
    command: Launcher
  ) => Effect.Effect<Execution, GuestError, Scope.Scope>;
}

export const markName = "CLANKERBOX_EXEC";

export type Leaving = "stop" | "delete";

export const leavingPhase = {
  stop: "stopping",
  delete: "deleting",
} as const satisfies Record<Leaving, string>;

const tailLength = 65_536;

const tail = () => {
  const decoder = new TextDecoder();
  let kept = "";

  return {
    push: (chunk: Uint8Array) =>
      Effect.sync(() => {
        kept = (kept + decoder.decode(chunk, { stream: true })).slice(
          -tailLength
        );
      }),
    text: () => (kept + decoder.decode()).slice(-tailLength),
  };
};

const drain = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  machine: Target,
  command: Launcher,
  output: ReturnType<typeof tail>
) {
  const execution = yield* runtime.exec(machine, command);

  return yield* Effect.zipWith(
    execution.exitCode,
    Stream.runForEach(execution.output, output.push),
    (code) => code,
    { concurrent: true }
  );
});

const end = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  machine: Target,
  mark: string
) {
  const output = tail();

  const code = yield* drain(runtime, machine, { end: mark }, output).pipe(
    Effect.scoped,
    timeoutFail(
      endTimeout,
      () =>
        new Internal({
          message: `the end didn't finish within ${Duration.format(endTimeout)}`,
        })
    )
  );

  if (code !== 0) {
    const text = lastLines(output.text());

    return yield* new Internal({
      message:
        text === ""
          ? `the end exited ${code} and printed nothing`
          : `the end exited ${code}: ${text}`,
    });
  }
});

const endedBy = (
  exit: Exit.Exit<unknown, unknown>,
  timeout: Duration.Duration
) => {
  if (Exit.isSuccess(exit)) {
    return `past its ${Duration.format(timeout)} limit`;
  }

  return Exit.hasInterrupts(exit)
    ? "whose request ended before its exit code"
    : "whose runtime failed before its exit code";
};

type Ending =
  | { readonly _tag: "exited"; readonly code: number }
  | { readonly _tag: "cut" }
  | { readonly _tag: "unended"; readonly why: string };

export const ran = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  machine: Target,
  invocation: Invocation,
  timeout: Duration.Duration,
  script: "setup" | "preparation" | "leave",
  onFailure: Effect.Effect<unknown> = Effect.void
) {
  const output = tail();

  const mark = Hex.encode(
    globalThis.crypto.getRandomValues(new Uint8Array(16))
  );

  let dispatched = false;
  let unended: string | undefined;

  const command = {
    ...invocation,
    mark,
    leaving: script === "leave",
    beforeDispatch: Effect.sync(() => {
      dispatched = true;
    }),
  };

  const code = yield* drain(runtime, machine, command, output).pipe(
    Effect.timeoutOption(timeout),
    Effect.onExit((exit) =>
      !dispatched || (Exit.isSuccess(exit) && Option.isSome(exit.value))
        ? Effect.void
        : end(runtime, machine, mark).pipe(
            Effect.catch((error) => {
              unended = error.message;

              return Effect.logWarning(
                `couldn't end in ${machine.name} the command of an exec ${endedBy(exit, timeout)}, which may still run there${script === "setup" ? "" : `: ${error.message}`}`
              );
            })
          )
    ),
    Effect.scoped,
    Effect.onExit((exit) =>
      dispatched && !(Exit.isSuccess(exit) && Option.contains(exit.value, 0))
        ? Effect.asVoid(onFailure)
        : Effect.void
    )
  );

  if (!dispatched && script !== "leave" && Option.isNone(code)) {
    return yield* new GuestUnavailable({ reason: "not-ready" });
  }

  const ending = Option.match(code, {
    onSome: (value): Ending => ({ _tag: "exited", code: value }),
    onNone: (): Ending =>
      unended === undefined
        ? { _tag: "cut" }
        : { _tag: "unended", why: unended },
  });

  return { ending, output: output.text() };
});

export const runInGuest = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  script: "setup" | "preparation",
  machine: Target,
  invocation: Invocation,
  timeout: Duration.Duration,
  onFailure?: Effect.Effect<unknown>
) {
  const { ending, output } = yield* ran(
    runtime,
    machine,
    invocation,
    timeout,
    script,
    onFailure
  ).pipe(
    Effect.mapError((error) =>
      script === "setup" && error._tag !== "GuestUnavailable"
        ? new Internal({ message: "setup could not finish in the guest" })
        : error
    )
  );

  const details =
    script === "setup" ? "" : `; its last output:\n${lastLines(output)}`;

  if (ending._tag === "exited") {
    if (ending.code === 0) {
      return;
    }

    return yield* new ScriptFailed({
      message: `${script} exited ${ending.code}${details}`,
      script,
    });
  }

  const warning =
    ending._tag === "unended"
      ? ` and couldn't then be ended, so it may still run in the guest${script === "setup" ? "" : `: ${ending.why}`}`
      : "";

  return yield* new ScriptFailed({
    message: `${script} ran past its ${Duration.format(timeout)} timeout${warning}${details}`,
    script,
  });
});
