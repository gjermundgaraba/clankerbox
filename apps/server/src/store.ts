import { Handle } from "@clankerbox/host-contract";
import type { Step } from "@clankerbox/host-contract";
import {
  Build,
  Desired,
  HostError,
  Labels,
  NotFound,
  SshEndpoint,
  RuntimeName,
  Sizes,
  Unasked,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Conflict, Internal, Phase } from "@gjermundgaraba/clankerbox-sdk";
import { Context, Effect, Schema, SchemaGetter } from "effect";
import type {
  Array as Arr,
  DateTime,
  Result,
  Scope,
  Duration,
  Option,
} from "effect";

import type { CopyRow } from "./copy-chart.ts";
import type { MachineRow } from "./machine-chart.ts";

export type { MachineState } from "@clankerbox/host-contract";

export class CannotStart extends Schema.TaggedError<
  CannotStart,
  { readonly brand: unique symbol }
>()("CannotStart", {
  message: Schema.String,
}) {}

const UndefinedFromNull = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(
    Schema.decodeTo(Schema.UndefinedOr(Schema.toType(schema)), {
      decode: SchemaGetter.transform((value) => value ?? undefined),
      encode: SchemaGetter.transform((value) => value ?? null),
    })
  );

export const Source = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("base") }),
  Schema.Struct({ kind: Schema.Literal("build") }),
  Schema.Struct({
    kind: Schema.Literal("copy"),
    name: Schema.String,
    template: Schema.String,
  }),
]);

export type Source = typeof Source.Type;

export const templateOf = (source: Source): string | undefined =>
  source.kind === "copy" ? source.template : undefined;

export const Lease = Schema.Struct({
  resource: Schema.Literals(["machine", "copy"]),
  name: Schema.String,
  mode: Schema.Literals(["own", "share"]),
});

export type Lease = typeof Lease.Type;

export type Watched = Lease["resource"] | "template";

export const notFound = (resource: Lease["resource"], name: string): NotFound =>
  new NotFound({ message: `no ${resource} ${name}`, id: name });

const operationFields = <
  const R extends Lease["resource"],
  const K extends ReadonlyArray<Step["_tag"]>,
>(
  resource: R,
  kinds: K
) => ({
  id: Schema.String,
  kind: Schema.Literals(kinds),
  resource: Schema.Literal(resource),
  name: Schema.String,
  host: Schema.String,
  boot: Schema.String,
  sequence: Schema.Int,
  leases: Schema.fromJsonString(Schema.Array(Lease)),
});

export const Resize = Schema.Struct({
  ...operationFields("machine", ["resize"]),
  to: Schema.fromJsonString(Sizes),
});

export const Operations = {
  machine: Schema.Union([
    Schema.Struct(
      operationFields("machine", ["make", "start", "stop", "remove"])
    ),
    Resize,
  ]),
  copy: Schema.Struct(operationFields("copy", ["publish", "deleteCopy"])),
};

export const Operation = Schema.Union([Operations.machine, Operations.copy]);

export type Operation = typeof Operation.Type;

export type OperationOn<K extends Lease["resource"]> =
  (typeof Operations)[K]["Type"];

export type Begin<O extends Operation = Operation> = O extends unknown
  ? Omit<O, "sequence">
  : never;

export type MachinePhase = Exclude<Phase, "waiting">;

const made = {
  name: Schema.String,
  instance: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  base: Schema.String,
  cpu: Schema.Int,
  ramMib: Schema.Int,
  diskGib: Schema.Int,
  host: Schema.String,
  handle: UndefinedFromNull(Handle),
  error: UndefinedFromNull(Schema.fromJsonString(HostError)),
};

export const Facts = Schema.Struct({
  ...made,
  runtime: RuntimeName,
  labels: UndefinedFromNull(Schema.fromJsonString(Labels)),
  endpoint: UndefinedFromNull(Schema.fromJsonString(SshEndpoint)),
  desired: Desired.pick(["running", "stopped"]),
  prepared: Schema.BooleanFromBit,
  resize: UndefinedFromNull(Schema.fromJsonString(Sizes)),
  source: Schema.fromJsonString(Source),
  hostKey: UndefinedFromNull(Schema.String),
  undoneAt: UndefinedFromNull(Schema.DateTimeUtcFromString),
  boots: Schema.Int,
  booting: Schema.BooleanFromBit,
  unasked: UndefinedFromNull(Schema.fromJsonString(Unasked)),
});

export type Facts = typeof Facts.Type;

export type ShownPhase = "publishing" | "ready" | "failed" | "deleting";

export const CopyFacts = Schema.Struct({
  ...made,
  machine: Schema.String,
  failedAt: UndefinedFromNull(Schema.DateTimeUtcFromString),
  builderInstance: Schema.String,
  build: Schema.String,
});

export type CopyFacts = typeof CopyFacts.Type;

export const BuildRow = Schema.Struct({
  number: Schema.Int,
  createdAt: Schema.DateTimeUtcFromString,
  phase: Build.fields.phase,
  error: UndefinedFromNull(Schema.fromJsonString(HostError)),
  host: Schema.String,
  builder: UndefinedFromNull(Schema.String),
  base: Schema.String,
  cpu: Schema.Int,
  ramMib: Schema.Int,
  diskGib: Schema.Int,
  setupTimeoutSeconds: UndefinedFromNull(Schema.Int),
});

export type BuildRow = typeof BuildRow.Type;

export const TemplateFacts = Schema.Struct({
  name: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
});

export type TemplateRow = typeof TemplateFacts.Type & {
  readonly builds: Arr.NonEmptyReadonlyArray<BuildRow>;
};

export interface Rows {
  readonly machine: MachineRow;
  readonly copy: CopyRow;
}

export type Advanced<R> =
  | {
      readonly at: "written";
      readonly next: R | "removed";
      readonly moved: boolean;
    }
  | { readonly at: "absent" }
  | { readonly at: "busy"; readonly by: Operation };

export interface Decision<R, O extends Operation> {
  readonly next: R | "removed";
  readonly begin?: Begin<O>;
  readonly finish: boolean;
}

export type Decide<R, K extends Lease["resource"]> = (
  row: R,
  op: OperationOn<K> | undefined,
  gone?: Lease
) => Decision<R, OperationOn<K>>;

export type AdvanceOf<R, K extends Lease["resource"]> = (
  resource: K,
  name: string,
  decide: Decide<R, K>
) => Effect.Effect<Advanced<R>, Internal>;

export interface Interface {
  readonly watch: (
    resource: Watched,
    name: string
  ) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  readonly machines: Effect.Effect<readonly MachineRow[], Internal>;
  readonly findMachine: (
    name: string
  ) => Effect.Effect<Option.Option<MachineRow>, Internal>;
  readonly insertMachine: (
    row: MachineRow
  ) => Effect.Effect<void, Conflict | Internal>;
  readonly advance: <K extends Lease["resource"]>(
    resource: K,
    name: string,
    decide: Decide<Rows[K], K>
  ) => Effect.Effect<Advanced<Rows[K]>, Internal>;
  readonly expire: (before: DateTime.Utc) => Effect.Effect<void, Internal>;
  readonly copies: Effect.Effect<readonly CopyRow[], Internal>;
  readonly publishedBy: (
    builderInstance: string
  ) => Effect.Effect<readonly Handle[], Internal>;
  readonly findCopy: (
    name: string
  ) => Effect.Effect<Option.Option<CopyRow>, Internal>;
  readonly findBuildCopy: (
    build: string,
    host: string
  ) => Effect.Effect<Option.Option<CopyRow>, Internal>;
  readonly insertCopy: (
    row: CopyRow
  ) => Effect.Effect<void, Conflict | Internal>;
  readonly templates: Effect.Effect<readonly TemplateRow[], Internal>;
  readonly findTemplate: (
    name: string
  ) => Effect.Effect<Option.Option<TemplateRow>, Internal>;
  readonly advanceTemplate: <A extends TemplateRow | "removed", E>(
    name: string,
    decide: (
      found: Option.Option<TemplateRow>,
      lastBuild: number
    ) => Result.Result<A, E>
  ) => Effect.Effect<A, E | Internal>;
  readonly operationOn: <K extends Lease["resource"]>(
    resource: K,
    name: string
  ) => Effect.Effect<Option.Option<OperationOn<K>>, Internal>;
  readonly hostBoot: (
    host: string
  ) => Effect.Effect<Option.Option<string>, Internal>;
  readonly recordBoot: (
    host: string,
    boot: string
  ) => Effect.Effect<void, Internal>;
}

export class Store extends Context.Service<Store, Interface>()(
  "@clankerbox/server/Store"
) {}

export const readUntil = <A, E>(
  store: Pick<Interface, "watch">,
  resource: Watched,
  name: string,
  read: Effect.Effect<A, E>,
  done: (found: A) => boolean,
  orEvery?: Duration.Duration
): Effect.Effect<A, E> =>
  Effect.scoped(
    Effect.gen(function* () {
      const written = yield* store.watch(resource, name);

      const wake =
        orEvery === undefined
          ? written
          : Effect.timeoutOption(written, orEvery);

      const until = (found: A): Effect.Effect<A, E> =>
        done(found)
          ? Effect.succeed(found)
          : Effect.flatMap(Effect.andThen(wake, read), until);

      return yield* Effect.flatMap(read, until);
    })
  );
