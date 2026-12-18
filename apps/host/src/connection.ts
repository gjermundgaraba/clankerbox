import {
  endTimeout,
  GuestUnavailable,
  Internal,
  version,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  attach,
  boundedWrites,
} from "@gjermundgaraba/clankerbox-sdk/session-http";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Path,
  Pull,
  Scope,
  Stream,
} from "effect";
import { Hex } from "effect/encoding";
import type { Socket } from "effect/socket";

import { markName } from "./exec.ts";
import type { Invocation, Launcher } from "./exec.ts";
import { identityScript } from "./guest.ts";
import { inTime, timeoutFail } from "./runtime.ts";
import type { Command, Interface as Runtime, Target } from "./runtime.ts";

const encoder = new TextEncoder();

const unavailable = () => new GuestUnavailable({ reason: "transport" });

const notReady = () => new GuestUnavailable({ reason: "not-ready" });

const directory = `\${CLANKERBOX_ROOT-}/var/lib/clankerbox`;

const programs = [
  { name: "guest", suffix: "", mode: "700" },
  { name: "clankermux", suffix: "-clankermux", mode: "755" },
];

const launch = `exec "${directory}/guest" "$@"`;

const digest = [
  "hash() {",
  "  if command -v sha256sum >/dev/null; then",
  '    sha256sum <"$1"',
  "  else",
  '    shasum -a 256 <"$1"',
  '  fi | cut -d " " -f 1',
  "}",
].join("\n");

const inspect = [
  "set -eu",
  digest,
  "(",
  identityScript,
  ")",
  "/usr/bin/uname -sm",
  `cd "${directory}"`,
  "check() {",
  '  if [ -O "$1" ] && [ -n "$(find "$1" -prune -type f -perm "$2" -print)" ]; then',
  '    hash "$1"',
  "  else",
  "    echo -",
  "  fi",
  "}",
  ...programs.map(({ name, mode }) => `check ${name} ${mode}`),
].join("\n");

const install = [
  "set -eu",
  "umask 077",
  digest,
  `dst="${directory}/$1"`,
  '[ ! -d "$dst" ]',
  'tmp=$(mktemp "$dst.XXXXXX")',
  `trap 'rm -f "$tmp"' EXIT`,
  'cat >"$tmp"',
  '[ "$3" = "$(hash "$tmp")" ]',
  'chmod "$2" "$tmp"',
  'mv -f "$tmp" "$dst"',
].join("\n");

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

const bootstrap = Effect.fnUntraced(function* (
  runtime: Runtime,
  machine: Target,
  command: Command
) {
  const process = yield* runtime.exec(machine, command);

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
}, Effect.scoped);

export const provisioner = Effect.fnUntraced(function* (runtime: Runtime) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return Effect.fn("Guest.provision")(
    function* (machine: Target) {
      const text = yield* bootstrap(runtime, machine, {
        argv: [
          "/bin/sh",
          "-c",
          inspect,
          "enroll",
          machine.instance,
          machine.name,
        ],
        input: Stream.empty,
      });

      const [system = "", ...existing] = text.split("\n");
      const target = artifact(system);

      if (target === undefined) {
        return yield* new GuestUnavailable({ reason: "version" });
      }

      for (const [index, { name, suffix, mode }] of programs.entries()) {
        const file = yield* path.fromFileUrl(
          new URL(`../guests/${target}${suffix}`, import.meta.url)
        );

        const hash = (yield* fs.readFileString(`${file}.sha256`)).trim();

        if (!/^[a-f0-9]{64}$/u.test(hash)) {
          return yield* notReady();
        }

        if (existing[index] !== hash) {
          const bytes = yield* fs.readFile(file);

          yield* bootstrap(runtime, machine, {
            argv: ["/bin/sh", "-c", install, "install", name, mode, hash],
            input: Stream.make(bytes),
          });
        }
      }
    },
    Effect.mapError((error) =>
      error._tag === "GuestUnavailable" ? error : unavailable()
    ),
    timeoutFail("60 seconds", notReady)
  );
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

  if (protocol !== "CBX1" || build !== version) {
    return yield* new GuestUnavailable({ reason: "version" });
  }

  if (name !== machine.name || instance !== machine.instance) {
    return yield* new GuestUnavailable({ reason: "identity" });
  }
});

const handshake = Effect.fnUntraced(
  function* (runtime: Runtime, machine: Target, argv: readonly string[]) {
    const nonce = Hex.encode(
      globalThis.crypto.getRandomValues(new Uint8Array(16))
    );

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

        yield* verify(
          machine,
          nonce,
          String.fromCodePoint(...hello.subarray(0, end))
        );
        break;
      }
    }

    return {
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
  },
  timeoutFail("30 seconds", notReady)
);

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

const request = ({ argv, stdin }: Invocation) => {
  const options = encoder.encode(JSON.stringify({ argv }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, options.length);

  return stdin === undefined
    ? Stream.make(length, options)
    : Stream.make(length, options, encoder.encode(stdin));
};

export const connected = (runtime: Runtime) => ({
  exec: Effect.fn("Guest.connect")(function* (
    machine: Target,
    command: Launcher
  ) {
    const { execution, dispatch } = yield* handshake(
      runtime,
      machine,
      "end" in command ? ["--end"] : ["--run", `${markName}=${command.mark}`]
    );

    if ("end" in command) {
      yield* dispatch(
        Stream.make(
          encoder.encode(`${command.end} ${Duration.toSeconds(endDeadline)}\n`)
        )
      );
    } else {
      yield* command.beforeDispatch;
      yield* dispatch(request(command));
    }

    return execution;
  }),
  session: Effect.fn("Guest.session")(function* (
    machine: Target,
    accept: Effect.Effect<Socket.Socket, Internal>
  ) {
    const { execution, dispatch } = yield* handshake(runtime, machine, []);
    const client = yield* Scope.fork(yield* Effect.scope);
    const { pull, writer } = yield* Scope.provide(acceptedPipe(accept), client);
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
          execution.output.pipe(boundedWrites, Stream.runForEach(writer.write)),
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
});
