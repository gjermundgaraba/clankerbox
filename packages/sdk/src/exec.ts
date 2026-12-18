import { Duration, Effect, Option, Schema, Stream } from "effect";

import { endTimeout, replyTimeout } from "./api.ts";
import { OperationInterrupted } from "./session.ts";
import type { Operation, Session } from "./session.ts";

const argument = Schema.String.check(
  Schema.makeFilter((text: string) => !text.includes("\0"))
);

const variable = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const metadata = Schema.Struct({
  argv: Schema.NonEmptyArray(argument),
  user: Schema.optionalKey(argument.check(Schema.isNonEmpty())),
  cwd: Schema.optionalKey(argument),
  env: Schema.optionalKey(
    Schema.Record(Schema.String, argument).check(
      Schema.makeFilter((env) =>
        Object.keys(env).every(
          (name) => name !== "CLANKERBOX_EXEC" && variable.test(name)
        )
      )
    )
  ),
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

const status = Schema.TaggedUnion({
  Exited: {
    code: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  },
  Signaled: { signal: Schema.Int.check(Schema.isGreaterThan(0)) },
  TimedOut: { confirmed: Schema.Boolean },
  NotStarted: {
    reason: Schema.Literals([
      "invalid",
      "user",
      "cwd",
      "not-found",
      "permission",
      "spawn",
    ]),
  },
});

export type ExecStatus = typeof status.Type;

export type ExecOptions<E = never, R = never> = typeof metadata.Type & {
  readonly stdin?: Stream.Stream<Uint8Array, E, R>;
  readonly stdout: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
  readonly stderr: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
};

const encode = Schema.encodeOption(Schema.fromJsonString(metadata));

const decode = Schema.decodeEffect(Schema.fromJsonString(status), {
  onExcessProperty: "error",
});

const invalid = { _tag: "NotStarted", reason: "invalid" } as const;

const interrupted = ({ id }: Operation) =>
  new OperationInterrupted({ id, outcome: "unknown" });

const read = Effect.fnUntraced(function* <E, R>(
  op: Operation,
  options: ExecOptions<E, R>
) {
  const header = Buffer.alloc(5);
  let target = header;
  let used = 0;
  let result: ExecStatus | undefined;

  yield* Stream.runForEach(
    op.output,
    Effect.fnUntraced(function* (bytes) {
      let offset = 0;

      while (offset < bytes.length) {
        if (result) {
          return yield* interrupted(op);
        }

        const take = Math.min(target.length - used, bytes.length - offset);
        target.set(bytes.subarray(offset, offset + take), used);
        offset += take;
        used += take;

        if (used !== target.length) {
          continue;
        }

        used = 0;

        if (target === header) {
          const size = header.readUInt32BE(1);

          if (size === 0 || size > 16_384) {
            return yield* interrupted(op);
          }

          target = Buffer.alloc(size);
          continue;
        }

        switch (header.readUInt8()) {
          case 1: {
            yield* options.stdout(target);
            break;
          }

          case 2: {
            yield* options.stderr(target);
            break;
          }

          case 3: {
            result = yield* Effect.mapError(decode(target.toString()), () =>
              interrupted(op)
            );
            break;
          }

          default: {
            return yield* interrupted(op);
          }
        }

        target = header;
      }
    })
  );

  if (!result) {
    return yield* interrupted(op);
  }

  return result;
});

const sending = (write: Operation["end"]) =>
  Effect.catchTag(write, "InputClosed", () => Effect.never);

const send = Effect.fnUntraced(function* <E, R>(
  op: Operation,
  request: Buffer,
  stdin?: Stream.Stream<Uint8Array, E, R>
) {
  yield* op.accepted;

  yield* sending(op.write(request));

  if (stdin) {
    yield* Stream.runForEach(stdin, (bytes) => sending(op.write(bytes)));
  }

  yield* sending(op.end);

  return yield* Effect.never;
});

/** Run one command. Interrupting resets its stream without confirming process exit. */
export const exec = Effect.fn("Client.exec")(function* <E = never, R = never>(
  session: Session,
  options: ExecOptions<E, R>
) {
  const encoded = encode(options);

  if (Option.isNone(encoded)) {
    return invalid;
  }

  const size = Buffer.byteLength(encoded.value);

  if (size > 4_194_304) {
    return invalid;
  }

  const request = Buffer.alloc(4 + size);
  request.writeUInt32BE(size);
  request.write(encoded.value, 4);

  const op = yield* session.open("exec");

  const run = Effect.zipWith(
    read(op, options),
    Effect.raceFirst(op.result, send(op, request, options.stdin)),
    (outcome) => outcome,
    { concurrent: true }
  );

  if (options.timeoutSeconds === undefined) {
    return yield* run;
  }

  return yield* Effect.timeoutOrElse(run, {
    duration: Duration.sum(
      Duration.seconds(options.timeoutSeconds),
      Duration.sum(endTimeout, replyTimeout)
    ),
    orElse: () => interrupted(op),
  });
}, Effect.scoped);
