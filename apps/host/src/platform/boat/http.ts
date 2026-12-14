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
}) {}

export class Unreadable extends Schema.TaggedError<
  Unreadable,
  { readonly brand: unique symbol }
>()("Unreadable", {
  message: Schema.String,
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

const askedToWait = (
  call: string,
  response: HttpClientResponse.HttpClientResponse,
  why: string
): Effect.Effect<never, Busy> =>
  Effect.flatMap(retryAfter(response), (wait) =>
    Effect.fail(
      new Busy({
        message: `${call} answered ${why}, which asks to be waited out`,
        wait,
      })
    )
  );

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

export type Repeats = "idempotent" | "once";

const backoff = Schedule.exponential(Duration.millis(250)).pipe(
  Schedule.modifyDelay(({ input, duration }) =>
    Effect.succeed(
      input instanceof Busy ? Duration.max(duration, input.wait) : duration
    )
  )
);

export const askedAgain =
  (repeats: Repeats) =>
  <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E | Busy, R> =>
    Effect.retry(call, {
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
            })
          )
      )
    );

const Envelope = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    })
  ),
});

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

interface Answer<A> {
  readonly status: number;
  readonly body: A;
}

const refusalOf = (status: number, body: unknown) => {
  const envelope = Option.getOrUndefined(
    Schema.decodeUnknownOption(Envelope)(body)
  );

  return new Refused({
    status,
    code: envelope?.error?.code ?? envelope?.code ?? `http_${status}`,
    message:
      envelope?.error?.message ??
      envelope?.message ??
      `boat answered HTTP ${status}`,
  });
};

const refusal = (
  call: string,
  response: HttpClientResponse.HttpClientResponse
): Effect.Effect<never, Refused | Unanswered | Busy> =>
  Effect.gen(function* () {
    const { status } = response;

    const refused = refusalOf(
      status,
      yield* Effect.orElseSucceed(response.json, () => undefined)
    );

    if (status >= 500 && refused.code === `http_${status}`) {
      return yield* new Unanswered({
        message: `${call}: HTTP ${status} with no answer of boat's, as a gateway gives`,
      });
    }

    if (
      asksToWait.has(refused.code) ||
      (status === tooManyRequests && !noRoom.has(refused.code))
    ) {
      return yield* askedToWait(call, response, refused.code);
    }

    return yield* refused;
  });

export const sender =
  (http: HttpClient.HttpClient, url: string, key: Redacted.Redacted) =>
  <A>(
    request: HttpClientRequest.HttpClientRequest,
    decode: Schema.Decoder<A>,
    repeats: Repeats = "idempotent"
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
                Effect.mapError(
                  (error) =>
                    new Unanswered({
                      message: `${call}: an answer it couldn't read: ${error.message}`,
                    })
                )
              )
        ),
        within(request.method === "GET" ? "read" : "change", call),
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

interface Change<A, S, E, F, G, R> {
  readonly send: Effect.Effect<S, E | Unanswered, R>;
  readonly rested: Effect.Effect<A, F, R>;
  readonly holds: (rested: A) => boolean;
  readonly unheld: (rested: A, last: Unanswered) => G;
}

export function sentUntilHeld<A, H extends A, S, E, F, G, R>(
  change: Change<A, S, E, F, G, R> & {
    readonly holds: (rested: A) => rested is H;
  }
): Effect.Effect<S | H, E | F | G, R>;
export function sentUntilHeld<A, S, E, F, G, R>(
  change: Change<A, S, E, F, G, R>
): Effect.Effect<S | A, E | F | G, R>;
export function sentUntilHeld<A, S, E, F, G, R>(
  change: Change<A, S, E, F, G, R>
): Effect.Effect<S | A, E | F | G, R> {
  const sent = (tries: number): Effect.Effect<S | A, E | F | G, R> => {
    const read = (last: Unanswered) =>
      Effect.filterOrElse(change.rested, change.holds, (found) =>
        tries > 1 ? sent(tries - 1) : Effect.fail(change.unheld(found, last))
      );

    return Effect.catchIf(
      change.send,
      (error): error is Unanswered => error instanceof Unanswered,
      read
    );
  };

  return sent(triesAfterLoss);
}
