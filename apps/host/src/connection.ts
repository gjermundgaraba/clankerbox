import {
  endTimeout,
  GuestUnavailable,
  Internal,
  StartupHook,
  version,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  attach,
  boundedWrites,
  frameMetadata,
  maxExecOptionsBytes,
} from "@gjermundgaraba/clankerbox-sdk/session-http";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Pull,
  Schema,
  Scope,
  Stream,
} from "effect";
import { Hex } from "effect/encoding";
import type { Socket } from "effect/socket";

import { admin, markName } from "./exec.ts";
import type { Launcher } from "./exec.ts";
import { inspect, install, launch, programs } from "./installation.ts";
import { atLeast, inTime, timeoutFail } from "./runtime.ts";
import type { Execution, Interface as Runtime, Target } from "./runtime.ts";

const isStartup = Schema.is(StartupHook);

const encoder = new TextEncoder();

const unavailable = () => new GuestUnavailable({ reason: "transport" });

const notReady = () => new GuestUnavailable({ reason: "not-ready" });

const incompatible = () => new GuestUnavailable({ reason: "version" });

const release = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u;

const supportsMaintenance = (build: string) =>
  release.test(build) &&
  release.test(version) &&
  atLeast("0.48.0")(build) &&
  !atLeast(version)(build);

const challenge = () =>
  Hex.encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));

const artifact = (system: string) => {
  switch (system) {
    case "Linux x86_64": {
      return "linux-x64";
    }

    case "Linux aarch64": {
      return "linux-arm64";
    }

    case "Darwin arm64": {
      return "darwin-arm64";
    }

    default: {
      return undefined;
    }
  }
};

const result = Effect.fnUntraced(function* (process: Execution) {
  const [answer, status] = yield* Effect.all(
    [
      Stream.runFoldEffect(
        process.output,
        () => "",
        (text, part) =>
          text.length + part.length > 512
            ? Effect.fail(notReady())
            : Effect.succeed(text + new TextDecoder().decode(part))
      ),
      process.exitCode,
    ],
    { concurrency: "unbounded" }
  );

  if (status !== 0) {
    return yield* notReady();
  }

  return answer;
});

const verify = Effect.fnUntraced(function* (
  machine: Target,
  nonce: string,
  line: string
) {
  const [protocol, received, build, name, instance, extra] = line.split(" ");

  if (received !== nonce || extra !== undefined || instance === undefined) {
    return yield* notReady();
  }

  if (protocol !== "CBX1" || build === undefined) {
    return yield* incompatible();
  }

  if (name !== machine.name || instance !== machine.instance) {
    return yield* new GuestUnavailable({ reason: "identity" });
  }

  if (build !== version && !supportsMaintenance(build)) {
    return yield* incompatible();
  }

  return build;
});

const handshake = Effect.fnUntraced(function* (
  runtime: Runtime,
  machine: Target,
  argv: readonly string[]
) {
  const nonce = challenge();

  const accepted = yield* Deferred.make<Stream.Stream<Uint8Array>>();

  const task = yield* runtime
    .exec(machine, {
      argv: ["/bin/sh", "-c", launch, "guest", ...argv],
      input: Stream.concat(
        Stream.make(encoder.encode(`${nonce}\n`)),
        Stream.unwrap(Deferred.await(accepted))
      ),
    })
    .pipe(Effect.mapError(unavailable));

  const pull = yield* Stream.toPull(task.output);
  const hello = new Uint8Array(512);
  let length = 0;

  let build: string;

  while (true) {
    const parts = yield* pull.pipe(
      Pull.catchDone(() => Effect.fail(unavailable())),
      Effect.mapError(unavailable)
    );

    for (const part of parts) {
      if (length + part.length > hello.length) {
        return yield* notReady();
      }

      hello.set(part, length);
      length += part.length;
    }

    const end = hello.indexOf(10);

    if (end !== -1) {
      if (end !== length - 1) {
        return yield* notReady();
      }

      build = yield* verify(
        machine,
        nonce,
        String.fromCodePoint(...hello.subarray(0, end))
      );
      break;
    }
  }

  return {
    build,
    execution: {
      output: Stream.fromPull(Effect.succeed(pull)),
      exitCode: task.exitCode,
    },
    dispatch: (input: Stream.Stream<Uint8Array>) =>
      Deferred.succeed(
        accepted,
        Stream.concat(Stream.make(encoder.encode("+")), input)
      ),
  };
});

const acceptedPipe = (accept: Effect.Effect<Socket.Socket, Internal>) =>
  Effect.flatMap(accept, attach).pipe(
    Effect.catchTag("SocketError", () =>
      Effect.fail(
        new Internal({ message: "The host could not upgrade the session" })
      )
    ),
    inTime("the session upgrade")
  );

const endDeadline = Duration.subtract(endTimeout, Duration.seconds(5));

const request = (
  options: {
    readonly argv: readonly string[];
    readonly env?: Readonly<Record<string, string>> | undefined;
    readonly user?: string;
    readonly startup?: StartupHook;
    readonly scriptBytes?: number;
  },
  stdin: Stream.Stream<Uint8Array>
) => {
  const frame = frameMetadata(
    Option.some(JSON.stringify(options)),
    maxExecOptionsBytes
  );

  return frame === undefined
    ? Effect.fail(notReady())
    : Effect.succeed(Stream.concat(Stream.make(frame), stdin));
};

const maintain = Effect.fnUntraced(function* (
  runtime: Runtime,
  machine: Target,
  source: string,
  argv: readonly string[],
  input: Stream.Stream<Uint8Array>
) {
  const channel = yield* handshake(runtime, machine, [
    "--run",
    `${markName}=${challenge()}`,
  ]);

  if (channel.build === version) {
    return undefined;
  }

  if (channel.build !== source) {
    return yield* incompatible();
  }

  yield* channel.dispatch(yield* request({ argv }, input));

  return yield* result(channel.execution);
}, Effect.scoped);

export const connected = Effect.fnUntraced(function* (runtime: Runtime) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const provision = Effect.fn("Guest.provision")(
    function* (machine: Target, source?: string) {
      const run = (argv: readonly string[], input: Stream.Stream<Uint8Array>) =>
        source === undefined
          ? runtime
              .exec(machine, { argv, input })
              .pipe(Effect.flatMap(result), Effect.scoped)
          : maintain(runtime, machine, source, argv, input);

      const text = yield* run(
        inspect(machine, source === undefined ? "enroll" : "upgrade"),
        Stream.empty
      );

      if (text === undefined) {
        return;
      }

      const [system = "", ...existing] = text.split("\n");
      const target = artifact(system);

      if (target === undefined) {
        return yield* incompatible();
      }

      const chunks: Uint8Array[] = [];

      const files = yield* Effect.forEach(
        programs,
        Effect.fnUntraced(function* ({ name, suffix }, index) {
          const file = yield* path.fromFileUrl(
            new URL(`../guests/${target}${suffix}`, import.meta.url)
          );

          const hash = (yield* fs.readFileString(`${file}.sha256`)).trim();
          const found = existing[index];

          if (
            !/^[a-f0-9]{64}$/u.test(hash) ||
            found === undefined ||
            !/^(?:[a-f0-9]{64}|-)$/u.test(found)
          ) {
            return yield* notReady();
          }

          let size = 0;

          if (found !== hash) {
            const bytes = yield* fs.readFile(file);
            size = bytes.length;
            chunks.push(bytes);
          }

          return { name, hash, existing: found, size };
        })
      );

      if (chunks.length > 0) {
        yield* run(
          install(machine, system, files, challenge()),
          Stream.fromIterable(chunks)
        );
      }
    },
    Effect.mapError((error) =>
      error._tag === "GuestUnavailable" ? error : unavailable()
    )
  );

  const open = Effect.fnUntraced(
    function* (machine: Target, argv: readonly string[], leaving: boolean) {
      const probe = yield* Scope.fork(yield* Effect.scope);

      const first = yield* Scope.provide(
        handshake(runtime, machine, argv),
        probe
      );

      if (first.build === version || leaving) {
        return first;
      }

      yield* Scope.close(probe, Exit.succeed(undefined));
      yield* provision(machine, first.build);
      const current = yield* handshake(runtime, machine, argv);

      if (current.build !== version) {
        return yield* incompatible();
      }

      return current;
    },
    timeoutFail("30 seconds", notReady)
  );

  return {
    provision: (machine: Target) =>
      provision(machine).pipe(timeoutFail("60 seconds", notReady)),
    verify: (machine: Target) =>
      open(machine, [], false).pipe(Effect.asVoid, Effect.scoped),
    exec: Effect.fn("Guest.connect")(function* (
      machine: Target,
      command: Launcher
    ) {
      const { execution, dispatch } = yield* open(
        machine,
        "end" in command ? ["--end"] : ["--run", `${markName}=${command.mark}`],
        "end" in command ||
          command.kind === "beforeStop" ||
          command.kind === "beforeDelete"
      );

      if ("end" in command) {
        yield* dispatch(
          Stream.make(
            encoder.encode(
              `${command.end} ${Duration.toSeconds(endDeadline)}\n`
            )
          )
        );
      } else {
        const { input } = command;

        const bytes = encoder.encode(
          "script" in input ? input.script : input.stdin
        );

        const payload = yield* request(
          "script" in input
            ? {
                argv: [],
                user: admin,
                scriptBytes: bytes.length,
                env: input.env,
              }
            : {
                argv: input.argv,
                env: input.env,
                ...(isStartup(command.kind)
                  ? { startup: command.kind, user: admin }
                  : {}),
              },
          bytes.length === 0 ? Stream.empty : Stream.make(bytes)
        );

        yield* command.beforeDispatch;
        yield* dispatch(payload);
      }

      return execution;
    }),
    session: Effect.fn("Guest.session")(function* (
      machine: Target,
      accept: Effect.Effect<Socket.Socket, Internal>
    ) {
      const { execution, dispatch } = yield* open(machine, [], false);
      const client = yield* Scope.fork(yield* Effect.scope);

      const { pull, writer } = yield* Scope.provide(
        acceptedPipe(accept),
        client
      );

      const exited = yield* Effect.forkScoped(execution.exitCode);
      const disconnected = yield* Deferred.make<undefined>();

      const input = Stream.fromPull(Effect.succeed(pull)).pipe(
        boundedWrites,
        Stream.ignore,
        Stream.ensuring(Deferred.succeed(disconnected, undefined))
      );

      yield* Effect.acquireUseRelease(
        dispatch(input),
        () =>
          Effect.raceAllFirst([
            Deferred.await(disconnected),
            Fiber.await(exited),
            execution.output.pipe(
              boundedWrites,
              Stream.runForEach(writer.write)
            ),
          ]).pipe(Effect.ignore),
        (_, exit) =>
          Effect.gen(function* () {
            yield* Scope.close(client, exit);
            yield* Effect.forkScoped(Stream.runDrain(execution.output));

            const status = yield* Fiber.join(exited).pipe(
              Effect.timeout(endTimeout),
              Effect.exit
            );

            if (Exit.isFailure(status) || status.value !== 0) {
              yield* Effect.logWarning(
                `Could not confirm session cleanup in ${machine.name}`
              );
            }
          })
      );
    }, Effect.scoped),
  };
});
