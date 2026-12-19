import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import {
  Clock,
  Duration,
  Effect,
  FileSystem,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect";
import { Headers, HttpClientRequest } from "effect/http";
import type { HttpClient, HttpClientResponse } from "effect/http";

import { CannotStart, timeoutFail } from "../../runtime.ts";
import { describe } from "../process.ts";

const loopback = /^(?:localhost|\[::1\]|127(?:\.\d{1,3}){3})$/u;

export const KeyedApiUrl = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const url = URL.parse(text);

    return (
      url?.protocol === "https:" ||
      (url?.protocol === "http:" && loopback.test(url.hostname)) ||
      "an https URL, or an http one to a loopback address, as the key rides on every request"
    );
  })
);

type Asked = "read" | "change";

const answerWithin: Readonly<Record<Asked, Duration.Duration>> = {
  read: Duration.seconds(30),
  change: Duration.minutes(1),
};

const stepWithin = Duration.minutes(10);

export const bounded =
  (what: string) =>
  <A, E, R>(step: Effect.Effect<A, E, R>): Effect.Effect<A, E | Internal, R> =>
    step.pipe(
      timeoutFail(
        stepWithin,
        () =>
          new Internal({
            message: `${what} didn't end at boat within ${Duration.format(stepWithin)}`,
          })
      ),
      Effect.uninterruptible
    );

export class Unanswered extends Schema.TaggedError<
  Unanswered,
  { readonly brand: unique symbol }
>()("Unanswered", {
  message: Schema.String,
}) {}

export class Busy extends Schema.TaggedError<
  Busy,
  { readonly brand: unique symbol }
>()("Busy", {
  message: Schema.String,
  wait: Schema.Duration,
  rateLimited: Schema.Boolean,
}) {}

export class Unreadable extends Schema.TaggedError<
  Unreadable,
  { readonly brand: unique symbol }
>()("Unreadable", {
  message: Schema.String,
  reason: Schema.optionalKey(Schema.Literal("sizeMismatch")),
}) {}

export class Refused extends Schema.TaggedError<
  Refused,
  { readonly brand: unique symbol }
>()("Refused", {
  status: Schema.Int,
  code: Schema.String,
  message: Schema.String,
}) {}

export type ApiError = Refused | Busy | Unanswered | Unreadable;

const lost =
  (call: string) =>
  (error: { readonly message: string }): Unanswered =>
    new Unanswered({ message: `${call}: ${error.message}` });

const within =
  (asked: Asked, call: string) =>
  <A, E, R>(answer: Effect.Effect<A, E, R>) =>
    answer.pipe(
      timeoutFail(
        answerWithin[asked],
        () =>
          new Unanswered({
            message: `${call}: no answer within ${Duration.format(answerWithin[asked])}`,
          })
      )
    );

const waits = { minimum: Duration.seconds(1), maximum: Duration.seconds(30) };

const retryAfter = (
  response: HttpClientResponse.HttpClientResponse
): Effect.Effect<Duration.Duration> =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    Duration.clamp(
      Option.match(Headers.get(response.headers, "retry-after"), {
        onNone: () => Duration.zero,
        onSome: (asked) =>
          Result.match(Headers.parseRetryAfter(asked), {
            onFailure: () => Duration.zero,
            onSuccess: (parsed) => Headers.retryAfterDelay(parsed, now),
          }),
      }),
      waits
    )
  );

const tooManyRequests = 429;

export const apiKey = (
  file: string
): Effect.Effect<Redacted.Redacted, CannotStart, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.readFileString(file).pipe(
      Effect.map((text) => Redacted.make(text.trim())),
      Effect.mapError(
        (error) =>
          new CannotStart({
            message: `couldn't read boat's API key from ${file}: ${describe(error)}`,
          })
      )
    );
  });

const triesPerCall = 6;

export type Repeats = "idempotent" | "once" | "never";

const backoff = Schedule.exponential(Duration.millis(250)).pipe(
  Schedule.modifyDelay(({ input, duration }) =>
    Effect.succeed(
      input instanceof Busy ? Duration.max(duration, input.wait) : duration
    )
  )
);

export const askedAgain =
  (repeats: Repeats) =>
  <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E | Busy, R> => {
    if (repeats === "never") {
      return call;
    }

    return Effect.retry(call, {
      while: (error) =>
        error instanceof Busy ||
        (repeats === "idempotent" && error instanceof Unanswered),
      schedule: backoff,
      times: triesPerCall - 1,
    }).pipe(
      Effect.catchIf(
        (error): error is E & Busy => error instanceof Busy,
        (busy) =>
          Effect.fail(
            new Busy({
              message: `${busy.message}, still at the last of its ${triesPerCall} sends`,
              wait: busy.wait,
              rateLimited: busy.rateLimited,
            })
          )
      )
    );
  };

const decodeCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(
        Schema.Union([
          Schema.String,
          Schema.Struct({
            code: Schema.optionalKey(Schema.String),
          }),
        ])
      ),
    })
  )
);

export const noRoom: ReadonlySet<string> = new Set([
  "limit_reached",
  "machine_class_plan_required",
  "rate_limited",
  "out_of_capacity",
  "no_ready_machine",
]);

const asksToWait = new Set([
  "IP_RATE_LIMIT_EXCEEDED",
  "sandbox_starting",
  "sandbox_stopping",
  "save_in_progress",
  "ssh_host_key_unavailable",
]);

const knownCodes = new Set([
  ...noRoom,
  ...asksToWait,
  "api_key_sandbox_forbidden",
  "idempotency_in_progress",
  "idempotency_key_reused",
  "sandbox_running_stop_first",
  "snapshot_data_expired",
]);

interface Answer<A> {
  readonly status: number;
  readonly body: A;
}

const refusal = (
  call: string,
  response: HttpClientResponse.HttpClientResponse
): Effect.Effect<never, Refused | Unanswered | Busy> =>
  Effect.gen(function* () {
    const { status } = response;
    const body = yield* Effect.orElseSucceed(response.text, () => undefined);
    const envelope = Option.getOrUndefined(decodeCode(body));

    const nested = Schema.is(Schema.String)(envelope?.error)
      ? undefined
      : envelope?.error?.code;

    const top = envelope?.code;

    const code =
      nested !== undefined && top !== undefined && top !== nested
        ? undefined
        : (nested ?? top);

    if (status >= 500 && code === undefined) {
      return yield* new Unanswered({
        message: `${call}: HTTP ${status} with no answer of boat's, as a gateway gives`,
      });
    }

    const asks = code !== undefined && asksToWait.has(code);

    if (
      asks ||
      (status === tooManyRequests && (code === undefined || !noRoom.has(code)))
    ) {
      const why = asks ? code : "HTTP 429";

      return yield* new Busy({
        message: `${call} answered ${why}, which asks to be waited out`,
        wait: yield* retryAfter(response),
        rateLimited:
          status < 500 && (code === "IP_RATE_LIMIT_EXCEEDED" || body === ""),
      });
    }

    return yield* new Refused({
      status,
      code: code ?? `http_${status}`,
      message: `boat answered HTTP ${status}${code !== undefined && knownCodes.has(code) ? `: ${code}` : ""}`,
    });
  });

export const sender =
  (http: HttpClient.HttpClient, url: string, key: Redacted.Redacted) =>
  <A>(
    request: HttpClientRequest.HttpClientRequest,
    decode: Schema.Decoder<A>,
    repeats: Repeats = "idempotent",
    beforeSend: Effect.Effect<void, Unreadable> = Effect.void
  ): Effect.Effect<Answer<A>, ApiError> => {
    const call = `${request.method} ${request.url}`;

    return http
      .execute(
        request.pipe(
          HttpClientRequest.prependUrl(url),
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.acceptJson
        )
      )
      .pipe(
        Effect.mapError(lost(call)),
        Effect.flatMap((response): Effect.Effect<Answer<A>, ApiError> =>
          response.status >= 400
            ? refusal(call, response)
            : response.json.pipe(
                Effect.flatMap(Schema.decodeEffect(decode)),
                Effect.map((body) => ({ status: response.status, body })),
                Effect.mapError((error) =>
                  error._tag === "SchemaError"
                    ? new Unreadable({ message: `${call}: malformed answer` })
                    : new Unanswered({ message: `${call}: unreadable answer` })
                )
              )
        ),
        within(request.method === "GET" ? "read" : "change", call),
        (send) => Effect.andThen(beforeSend, send),
        askedAgain(repeats)
      );
  };

export const triesAfterLoss = 3;

export function untilRest<A, B extends A, E, R>(
  read: Effect.Effect<A, E, R>,
  rests: (found: A) => found is B,
  poll: Duration.Duration
): Effect.Effect<B, E, R>;
export function untilRest<A, E, R>(
  read: Effect.Effect<A, E, R>,
  rests: (found: A) => boolean,
  poll: Duration.Duration
): Effect.Effect<A, E, R>;
export function untilRest<A, E, R>(
  read: Effect.Effect<A, E, R>,
  rests: (found: A) => boolean,
  poll: Duration.Duration
): Effect.Effect<A, E, R> {
  return Effect.repeat(read, { until: rests, schedule: Schedule.spaced(poll) });
}
