import {
  endTimeout,
  GuestUnavailable,
  scriptFailed,
  ScriptFailed,
} from "@gjermundgaraba/clankerbox-sdk";
import type { OperationEnv } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect, Exit, Option, References, Stream } from "effect";
import type { Scope } from "effect";
import { Hex } from "effect/encoding";

import { lastLines } from "./runtime.ts";
import type { Execution, Target, RuntimeError } from "./runtime.ts";

export type GuestError = RuntimeError | GuestUnavailable;

interface Invocation {
  readonly argv: readonly [string, ...string[]];
  readonly stdin?: string;
}

type Command = { readonly env?: OperationEnv | undefined } & (
  | { readonly script: string; readonly user: string }
  | Invocation
);

export type Launcher =
  | {
      readonly input: Command;
      readonly mark: string;
      readonly leaving: boolean;
      readonly beforeDispatch: Effect.Effect<void>;
    }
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

const drain = Effect.fnUntraced(
  function* (
    runtime: GuestRuntime,
    machine: Target,
    command: Launcher,
    output?: ReturnType<typeof tail>
  ) {
    const execution = yield* runtime.exec(machine, command);

    return yield* Effect.zipWith(
      execution.exitCode,
      output === undefined
        ? Stream.runDrain(execution.output)
        : Stream.runForEach(execution.output, output.push),
      (code) => code,
      { concurrent: true }
    );
  },
  Effect.withTracerEnabled(false),
  Effect.provideService(References.CurrentLoggers, new Set())
);

const end = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  machine: Target,
  mark: string,
  script: string
) {
  const ended = yield* drain(runtime, machine, { end: mark }).pipe(
    Effect.scoped,
    Effect.timeout(endTimeout),
    Effect.exit
  );

  if (Exit.isFailure(ended) || ended.value !== 0) {
    yield* Effect.logWarning(
      `${machine.name}: could not confirm cleanup of ${script}; it may still run in the guest`
    );
  }
});

type Script = "build" | "beforeSnapshot" | "beforeStop" | "beforeDelete";

const launch = (
  runtime: GuestRuntime,
  machine: Target,
  input: Command,
  timeout: Duration.Duration,
  script: Script | "preparation",
  output?: ReturnType<typeof tail>
) => {
  const mark = Hex.encode(
    globalThis.crypto.getRandomValues(new Uint8Array(16))
  );

  let dispatched = false;

  const command = {
    input,
    mark,
    leaving: script === "beforeStop" || script === "beforeDelete",
    beforeDispatch: Effect.sync(() => {
      dispatched = true;
    }),
  };

  const work = drain(runtime, machine, command, output).pipe(
    Effect.timeoutOption(timeout),
    Effect.onExit((exit) =>
      dispatched && (Exit.isFailure(exit) || Option.isNone(exit.value))
        ? end(runtime, machine, mark, script)
        : Effect.void
    ),
    Effect.scoped
  );

  return { work, dispatched: () => dispatched };
};

export const runPrivate = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  machine: Target,
  script: Script,
  input: Command,
  timeoutSeconds: number
): Effect.fn.Return<void, ScriptFailed> {
  const { work, dispatched } = launch(
    runtime,
    machine,
    input,
    Duration.seconds(timeoutSeconds),
    script
  );

  const code = yield* work.pipe(
    Effect.catchCause(() =>
      Effect.fail(
        scriptFailed(script, { _tag: dispatched() ? "unconfirmed" : "refused" })
      )
    )
  );

  if (Option.isNone(code)) {
    return yield* scriptFailed(script, { _tag: "deadline", timeoutSeconds });
  }

  if (code.value !== 0) {
    return yield* scriptFailed(script, { _tag: "exit", status: code.value });
  }
});

export const runInGuest = Effect.fnUntraced(function* (
  runtime: GuestRuntime,
  machine: Target,
  invocation: Invocation,
  timeout: Duration.Duration
) {
  const output = tail();

  const { work, dispatched } = launch(
    runtime,
    machine,
    invocation,
    timeout,
    "preparation",
    output
  );

  const code = yield* work;

  if (!dispatched() && Option.isNone(code)) {
    return yield* new GuestUnavailable({ reason: "not-ready" });
  }

  if (!Option.contains(code, 0)) {
    const reason = Option.isNone(code)
      ? `ran past its ${Duration.format(timeout)} timeout`
      : `exited ${code.value}`;

    return yield* new ScriptFailed({
      script: "preparation",
      message: `preparation ${reason}; its last output:\n${lastLines(output.text())}`,
    });
  }
});
