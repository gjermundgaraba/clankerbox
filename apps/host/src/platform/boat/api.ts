import { Effect, Option, Schema } from "effect";
import type { Redacted } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { sender, Unanswered, Unreadable } from "./http.ts";
import type { ApiError, Repeats } from "./http.ts";

export const BoatType = Schema.Literals([
  "small",
  "default",
  "large",
  "xlarge",
]);

export type BoatType = typeof BoatType.Type;

const Labels = Schema.Record(Schema.String, Schema.String);

export const Sandbox = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  stop: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ status: Schema.String }))
  ),
  type: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Labels),
  dataExpiredAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  hydrated: Schema.optionalKey(Schema.Boolean),
  monitoring: Schema.optionalKey(Schema.Unknown),
  holdsCreatorLogins: Schema.optionalKey(Schema.Unknown),
});

export type Sandbox = typeof Sandbox.Type;

export const running: ReadonlySet<string> = new Set([
  "ready",
  "idle",
  "running",
]);

export const stopping = (sandbox: Sandbox) =>
  sandbox.stop?.status === "pending" || sandbox.stop?.status === "failing";

export const restricted = (sandbox: Sandbox) =>
  sandbox.monitoring === true ||
  sandbox.holdsCreatorLogins === true ||
  ((sandbox.dataExpiredAt ?? null) === null &&
    !stopping(sandbox) &&
    (running.has(sandbox.state) || sandbox.state === "archived") &&
    (sandbox.monitoring !== false || sandbox.holdsCreatorLogins !== false));

const Window = Schema.NullOr(
  Schema.Struct({ limit: Schema.Int, used: Schema.Int })
);

const Limits = Schema.Struct({
  activeSandboxes: Schema.Int,
  maxActiveSandboxes: Schema.Int,
  starts: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        minute: Schema.optionalKey(Window),
        hour: Schema.optionalKey(Window),
        day: Schema.optionalKey(Window),
      })
    )
  ),
  machineTypes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ type: Schema.String, available: Schema.Boolean })
    )
  ),
});

export const SshKey = Schema.Struct({
  machineIp: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sshEndpoint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  hostKey: Schema.String,
});

export type SshKey = typeof SshKey.Type;

const SavedSnapshot = Schema.Struct({
  snapshotId: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.String,
  status: Schema.String,
  sourceSandboxId: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

const ListedSnapshot = Schema.Struct({
  name: Schema.String,
  sourceSandboxId: Schema.optionalKey(Schema.String),
});

export type ListedSnapshot = typeof ListedSnapshot.Type;

const One = Schema.Struct({ sandbox: Sandbox });

const Listed = Schema.Struct({
  sandboxes: Schema.Array(Sandbox),
  pageInfo: Schema.optionalKey(
    Schema.Struct({
      nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
    })
  ),
});

const SavedList = Schema.Struct({ snapshots: Schema.Array(ListedSnapshot) });

const SavedOne = Schema.Struct({ snapshot: SavedSnapshot });

export interface Body {
  readonly type?: BoatType | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly from?: string | undefined;
  readonly name?: string | undefined;
  readonly environment?: string | undefined;
}

const sealed = {
  noEnv: true,
  monitoring: false,
  ttlSeconds: null,
  requireDiskRetention: true,
};

const keyed = (path: string, body: Body, idempotencyKey: string) =>
  HttpClientRequest.post(path).pipe(
    HttpClientRequest.setHeader("Idempotency-Key", idempotencyKey),
    HttpClientRequest.bodyJsonUnsafe({ ...body, ...sealed })
  );

const resumeBody = Schema.decodeUnknownOption(
  Schema.Struct({ sandbox: Schema.optionalKey(Schema.NullOr(Sandbox)) })
);

const resumed =
  (id: string) =>
  ({ status, body }: { readonly status: number; readonly body: unknown }) => {
    const answer = resumeBody(body);
    const sandbox = Option.getOrUndefined(answer)?.sandbox ?? undefined;

    return {
      kind: status === 200 ? "kept" : "started",
      restricted:
        Option.isNone(answer) ||
        (sandbox !== undefined && (sandbox.id !== id || restricted(sandbox))),
    };
  };

const resumeOf = (id: string, type: BoatType | undefined) =>
  HttpClientRequest.post(`/sandboxes/${id}/resume`).pipe(
    HttpClientRequest.bodyJsonUnsafe({ noEnv: true, ttlSeconds: null, type })
  );

const unconfirmed = () =>
  new Unreadable({
    message: "Boat did not confirm sandbox isolation and state",
  });

export const make = (
  url: string,
  key: Redacted.Redacted,
  environment?: string
) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    const call = sender(http, url, key);

    const done = <A>(
      request: HttpClientRequest.HttpClientRequest,
      decode: Schema.Decoder<A>,
      repeats: Repeats = "idempotent",
      beforeSend?: Effect.Effect<void, Unreadable>
    ) =>
      Effect.map(
        call(request, decode, repeats, beforeSend),
        ({ body }) => body
      );

    const found = <A>(
      request: HttpClientRequest.HttpClientRequest,
      decode: Schema.Decoder<A>
    ): Effect.Effect<A | undefined, ApiError> =>
      done(request, decode).pipe(
        Effect.catchIf(
          (error) => error._tag === "Refused" && error.status === 404,
          () => Effect.undefined
        )
      );

    const list = (labels: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const sandboxes: Sandbox[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;

        do {
          const page = yield* done(
            HttpClientRequest.get("/sandboxes").pipe(
              HttpClientRequest.setUrlParams([
                ...Object.entries(labels).map(
                  ([name, value]) => ["label", `${name}=${value}`] as const
                ),
                ["limit", "200"],
                ...(cursor === undefined ? [] : [["cursor", cursor] as const]),
              ])
            ),
            Listed
          );

          sandboxes.push(...page.sandboxes);
          const next = page.pageInfo?.nextCursor ?? "";

          cursor = next === "" ? undefined : next;

          if (cursor !== undefined && seen.has(cursor)) {
            return yield* new Unanswered({
              message: `GET /sandboxes answered the page cursor ${cursor} twice, so its list has no end`,
            });
          }

          if (cursor !== undefined) {
            seen.add(cursor);
          }
        } while (cursor !== undefined);

        return sandboxes;
      });

    const sandbox = (id: string) =>
      found(HttpClientRequest.get(`/sandboxes/${id}`), One).pipe(
        Effect.map((answer) => answer?.sandbox),
        Effect.filterOrFail(
          (box) => box === undefined || box.id === id,
          () => new Unreadable({ message: "Boat returned another sandbox" })
        )
      );

    const confirmed = (id: string, state: "running" | "archived") =>
      sandbox(id).pipe(
        Effect.mapError(unconfirmed),
        Effect.filterOrFail(
          (box) =>
            box !== undefined &&
            !restricted(box) &&
            (box.dataExpiredAt ?? null) === null &&
            !stopping(box) &&
            (state === "archived"
              ? box.state === "archived"
              : running.has(box.state) && box.hydrated !== false),
          unconfirmed
        ),
        Effect.asVoid
      );

    return {
      limits: done(HttpClientRequest.get("/limits"), Limits),
      create: (body: Body, idempotencyKey: string) =>
        Effect.map(
          done(
            keyed(
              "/sandboxes",
              environment === undefined ? body : { ...body, environment },
              idempotencyKey
            ),
            One,
            "once"
          ),
          (answer) => answer.sandbox
        ),
      sandbox,
      sandboxes: list,
      resume: (id: string) =>
        Effect.map(
          call(resumeOf(id, undefined), Schema.Unknown, "once"),
          resumed(id)
        ),
      retype: (id: string, type: BoatType) =>
        Effect.map(
          call(resumeOf(id, type), Schema.Unknown, "once"),
          resumed(id)
        ),
      stop: (id: string) =>
        Effect.asVoid(
          done(
            HttpClientRequest.post(`/sandboxes/${id}/stop`).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                requireDiskRetention: true,
                exact: true,
              })
            ),
            Schema.Unknown
          )
        ),
      remove: (id: string) =>
        Effect.asVoid(
          found(
            HttpClientRequest.make("DELETE")(`/sandboxes/${id}`).pipe(
              HttpClientRequest.setHeader("X-Ascii-Confirm-Delete", id)
            ),
            Schema.Unknown
          )
        ),
      sshKey: (id: string, publicKey: string) =>
        done(
          HttpClientRequest.post(`/sandboxes/${id}/sshkey`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ key: publicKey })
          ),
          SshKey,
          "idempotent",
          confirmed(id, "running")
        ),
      save: (id: string, name: string) =>
        Effect.asVoid(
          done(
            HttpClientRequest.post("/saved-snapshots").pipe(
              HttpClientRequest.bodyJsonUnsafe({ sandboxId: id, name })
            ),
            Schema.Unknown,
            "once",
            confirmed(id, "archived")
          )
        ),
      saved: (name: string) =>
        Effect.map(
          found(HttpClientRequest.get(`/saved-snapshots/${name}`), SavedOne),
          (answer) => answer?.snapshot
        ),
      savedSnapshots: (namePrefix: string) =>
        Effect.map(
          done(
            HttpClientRequest.get("/saved-snapshots").pipe(
              HttpClientRequest.setUrlParam("namePrefix", namePrefix)
            ),
            SavedList
          ),
          ({ snapshots }) => snapshots
        ),
      unsave: (name: string) =>
        Effect.asVoid(
          found(
            HttpClientRequest.make("DELETE")(`/saved-snapshots/${name}`),
            Schema.Unknown
          )
        ),
    };
  });

export type Api = Effect.Success<ReturnType<typeof make>>;
