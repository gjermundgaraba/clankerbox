import { Handle, CopyStorage } from "@clankerbox/host-contract";
import type { Outcome, Step } from "@clankerbox/host-contract";
import {
  Origin,
  Platform,
  Port,
  EndpointId,
  Desired,
  HostError,
  Labels,
  Name,
  NotFound,
  RuntimeName,
  ScriptFailure,
  StartupHook,
  Sizes,
  Unasked,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Busy,
  Conflict,
  HoldLost,
  Unsizable,
  Declared,
  Transfer,
  actionsByName,
  MachineOperation,
  OperationResult,
  Internal,
  Hooks,
  SavedHooks,
  Phase,
  OperationEnv,
  Builder,
  Snapshot,
  SnapshotOperation,
} from "@gjermundgaraba/clankerbox-sdk";
import { Context, Effect, Schema, SchemaGetter } from "effect";
import type { DateTime, Duration, Latch, Scope, Option } from "effect";

import type { CopyRow } from "./copy-chart.ts";
import type { Member } from "./hosts.ts";
import type { Read, MachineRow } from "./machine-chart.ts";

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
  Schema.Struct({
    type: Schema.Literal("base"),
    name: Schema.String,
    binding: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    name: Schema.String,
    copy: Schema.String,
  }),
]);

export type Source = typeof Source.Type;

export const originOf = ({ type, name }: Source): Origin => ({ type, name });

export type Subject = keyof Rows;

export type Watched = Subject | "snapshotOperation";

export const notFound = (resource: Subject | "hooks", name: string): NotFound =>
  new NotFound({ message: `no ${resource} ${name}`, id: name });

const operationFields = <
  const R extends Subject,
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
});

export const Resize = Schema.Struct({
  ...operationFields("machine", ["resize"]),
  to: Schema.fromJsonString(Sizes),
});

export const Operations = {
  machine: Schema.Union([
    Schema.Struct(
      operationFields("machine", ["make", "start", "startup", "stop", "remove"])
    ),
    Resize,
  ]),
  copy: Schema.Struct(operationFields("copy", ["publish", "deleteCopy"])),
};

export const Operation = Schema.Union([Operations.machine, Operations.copy]);

export type Operation = typeof Operation.Type;

export type OperationOn<K extends Subject> = (typeof Operations)[K]["Type"];

export type Begin<O extends Operation = Operation> = O extends unknown
  ? Omit<O, "sequence">
  : never;

export type MachinePhase = Exclude<Phase, "waiting">;

const made = {
  name: Schema.String,
  instance: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  platform: Platform,
  cpu: Schema.Int,
  memoryMiB: Schema.Int,
  diskGiB: Schema.Int,
  host: Schema.String,
  error: UndefinedFromNull(Schema.fromJsonString(HostError)),
};

const StartupCursor = Schema.Struct({
  remaining: Schema.NonEmptyArray(StartupHook),
  reason: Schema.optionalKey(ScriptFailure),
});

export const Facts = Schema.Struct({
  ...made,
  revision: Schema.Int,
  handle: UndefinedFromNull(Handle),
  runtime: RuntimeName,
  labels: UndefinedFromNull(Schema.fromJsonString(Labels)),
  hooks: UndefinedFromNull(Name),
  startup: UndefinedFromNull(Schema.fromJsonString(StartupCursor)),
  desired: Desired.pick(["running", "stopped"]),
  prepared: Schema.BooleanFromBit,
  resize: UndefinedFromNull(Schema.fromJsonString(Sizes)),
  reservedMiB: UndefinedFromNull(Schema.Int),
  source: Schema.fromJsonString(Source),
  owner: UndefinedFromNull(Schema.String),
  undoneAt: UndefinedFromNull(Schema.DateTimeUtcFromString),
  boots: Schema.Int,
  booting: Schema.BooleanFromBit,
  unasked: UndefinedFromNull(Schema.fromJsonString(Unasked)),
});

export type Facts = typeof Facts.Type;

export type Peer = Pick<
  MachineRow,
  | "name"
  | "instance"
  | "handle"
  | "cpu"
  | "memoryMiB"
  | "reservedMiB"
  | "diskGiB"
  | "state"
>;

export type ShownPhase = "publishing" | "ready" | "failed" | "deleting";

export const CopyFacts = Schema.Struct({
  ...made,
  handle: UndefinedFromNull(
    Schema.fromJsonString(
      Schema.Union([
        Schema.TaggedStruct("local", { value: Handle }),
        CopyStorage,
      ])
    )
  ),
  origin: Schema.fromJsonString(Origin),
  machine: Schema.String,
  build: Schema.String,
});

export type CopyFacts = typeof CopyFacts.Type;

export interface Receipt {
  readonly original: string;
  readonly operation: typeof actionsByName.lookupRequest.success.Type;
}

export interface CommandIdentity {
  readonly id: string;
  readonly requestId: string;
  readonly original: string;
}

export interface Placement {
  readonly candidates: readonly Member[];
  readonly builder?: Builder;
}

export interface ProbeResult {
  readonly read?: Read;
  readonly sizes?: Sizes;
  readonly unsizable?: Unsizable;
}

export type Submission<
  C extends MachineOperation["command"] = MachineOperation["command"],
> = {
  readonly command: C;
  readonly env?: OperationEnv;
} & (
  | {
      readonly command: "create";
      readonly candidates: readonly Member[];
      readonly row: MachineRow;
      readonly read: Read;
    }
  | ({
      readonly name: string;
      readonly holdId?: string;
      readonly force?: boolean;
    } & (
      | { readonly command: "start"; readonly idleOnly?: true }
      | { readonly command: "stop" | "delete" | "retry" }
      | { readonly command: "resize"; readonly sizes: Sizes }
    ))
);

export interface BuildIdentity {
  readonly requestId: string;
  readonly target: string;
  readonly original: string;
  readonly effective: string;
}

const publication = {
  id: Schema.String,
  instance: Schema.String,
  endpointId: EndpointId,
  guestPort: Port,
};

export const Publication = Schema.Union([
  Schema.Struct({ ...publication, mode: Schema.Literal("tcp"), port: Port }),
  Schema.Struct({ ...publication, mode: Schema.Literal("http") }),
]);

export type Publication = typeof Publication.Type;

export type PublicationTarget = Pick<
  Publication,
  "id" | "instance" | "guestPort" | "mode"
>;

interface SnapshotPublication {
  readonly current: string | null;
  readonly writer: string | null;
  readonly output: CopyRow | undefined;
}

export interface Progress<A extends OperationResult = OperationResult> {
  readonly operation: A;
  readonly host?: string;
}

export interface Pending {
  readonly operation: SnapshotOperation;
  readonly builder: MachineRow | undefined;
  readonly output: CopyRow | undefined;
  readonly retire: boolean;
}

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

export type Decide<R, K extends Subject> = (
  row: R,
  op: OperationOn<K> | undefined,
  canPlace: (owner: string | undefined) => boolean
) => Decision<R, OperationOn<K>>;

export type AdvanceOf<R, K extends Subject> = (
  resource: K,
  name: string,
  decide: Decide<R, K>
) => Effect.Effect<Advanced<R>, Internal>;

export type ActionHandler<N extends keyof typeof actionsByName> = (
  input: (typeof actionsByName)[N]["input"]["Type"]
) => Effect.Effect<(typeof actionsByName)[N]["success"]["Type"], Declared<N>>;

export const CommandHold = Schema.Struct({
  id: Schema.String,
  holdId: Schema.String,
  instance: Schema.String,
  uid: Schema.Natural,
  session: Schema.String,
  boot: Schema.String,
  pid: Schema.Int,
  birth: Schema.String,
});

export type CommandHold = typeof CommandHold.Type;

type PromotionError = NotFound | Busy | HoldLost | Internal;

type Watch = (resource: Watched, name: string) => Effect.Effect<void>;

export interface Interface {
  readonly watch: Effect.Effect<Watch, never, Scope.Scope>;
  readonly stopIdle: (
    newId: () => string
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: string; readonly id: string }>,
    Internal
  >;
  readonly referencedHosts: Effect.Effect<ReadonlySet<string>, Internal>;
  readonly machines: Effect.Effect<readonly MachineRow[], Internal>;
  readonly machinesNamed: (
    names: readonly string[]
  ) => Effect.Effect<readonly MachineRow[], Internal>;
  readonly peers: (
    host: string,
    except: string
  ) => Effect.Effect<readonly Peer[], Internal>;
  readonly findMachine: (
    name: string
  ) => Effect.Effect<Option.Option<MachineRow>, Internal>;
  readonly insertMachine: (
    row: MachineRow
  ) => Effect.Effect<MachineRow, Conflict | Internal>;
  readonly publication: (
    target: PublicationTarget
  ) => Effect.Effect<Option.Option<Publication>, Internal>;
  readonly publications: (
    id?: string
  ) => Effect.Effect<readonly Publication[], Internal>;
  readonly lastPublishedPort: Effect.Effect<number, Internal>;
  readonly insertPublication: (
    row: Publication,
    activate: () => void
  ) => Effect.Effect<void, NotFound | Internal>;
  readonly removePublication: (
    endpointId: string
  ) => Effect.Effect<null, Internal>;
  readonly onWithdrawal: (
    withdraw: (endpointId: string) => void
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly saveHooks: (
    input: typeof actionsByName.saveHooks.input.Type
  ) => Effect.Effect<SavedHooks, Conflict | Internal>;
  readonly getHooks: (
    name: string
  ) => Effect.Effect<Hooks, NotFound | Internal>;
  readonly startupCommand: (
    op: OperationOn<"machine">,
    hook: StartupHook
  ) => Effect.Effect<Extract<Step, { _tag: "startup" }>["command"], Internal>;
  readonly leaveHook: (
    op: OperationOn<"machine">
  ) => Effect.Effect<Extract<Step, { _tag: "stop" }>["hook"], Internal>;
  readonly placement: (name: string) => Placement | undefined;
  readonly fingerprint: (input: string) => string;
  readonly holdMachine: ActionHandler<"holdMachine">;
  readonly renewHold: ActionHandler<"renewHold">;
  readonly releaseHold: ActionHandler<"releaseHold">;
  readonly reservation: (
    input: Pick<CommandHold, "id" | "holdId">
  ) => Effect.Effect<MachineRow, PromotionError>;
  readonly promoteHold: (
    command: CommandHold
  ) => Effect.Effect<void, PromotionError>;
  readonly commandHolds: (
    after: string,
    limit: number
  ) => Effect.Effect<readonly CommandHold[], Internal>;
  readonly commandMachine: (
    command: CommandHold
  ) => Effect.Effect<Option.Option<MachineRow>, Internal>;
  readonly endCommand: (command: CommandHold) => Effect.Effect<void, Internal>;
  readonly submit: <C extends MachineOperation["command"]>(
    identity: CommandIdentity,
    submission: Submission<C>,
    probe: (row: MachineRow) => Effect.Effect<ProbeResult>
  ) => Effect.Effect<MachineOperation, Declared<`${C}Machine`>>;
  readonly findCommand: (
    id: string
  ) => Effect.Effect<Option.Option<Progress<MachineOperation>>, Internal>;
  readonly matchesBuild: (
    id: string,
    effective: string
  ) => Effect.Effect<boolean, Internal>;
  readonly findReceipt: (
    requestId: string
  ) => Effect.Effect<Option.Option<Receipt>, Internal>;
  readonly joinBuild: (
    identity: BuildIdentity,
    source: Source
  ) => Effect.Effect<SnapshotOperation | undefined, Conflict | Internal>;
  readonly acceptBuild: (
    identity: BuildIdentity,
    row: MachineRow & { readonly owner: string },
    read: Read,
    placement: Placement & { readonly builder: Builder }
  ) => Effect.Effect<SnapshotOperation, Conflict | Internal>;
  readonly noteTransfer: (
    id: string,
    sample: Transfer | undefined
  ) => Effect.Effect<void, Internal>;
  readonly noteBuildStep: (
    id: string,
    step: NonNullable<Outcome["buildStep"]>
  ) => Effect.Effect<void, Internal>;
  readonly advance: <K extends Subject>(
    resource: K,
    name: string,
    decide: Decide<Rows[K], K>
  ) => Effect.Effect<Advanced<Rows[K]>, Internal>;
  readonly expire: (before: DateTime.Utc) => Effect.Effect<void, Internal>;
  readonly copies: Effect.Effect<readonly CopyRow[], Internal>;
  readonly findCopy: (
    name: string
  ) => Effect.Effect<Option.Option<CopyRow>, Internal>;
  readonly insertCopy: (
    row: CopyRow
  ) => Effect.Effect<void, Conflict | Internal>;
  readonly snapshots: Effect.Effect<readonly Snapshot[], Internal>;
  readonly findSnapshot: (
    name: string
  ) => Effect.Effect<Option.Option<Snapshot>, Internal>;
  readonly current: (
    name: string
  ) => Effect.Effect<Option.Option<CopyRow>, Internal>;
  readonly findSnapshotOperation: (
    id: string
  ) => Effect.Effect<Option.Option<Progress<SnapshotOperation>>, Internal>;
  readonly advanceSnapshot: (
    name: string,
    decide: (
      publication: SnapshotPublication
    ) =>
      | { readonly current: string | null; readonly error?: HostError }
      | undefined
  ) => Effect.Effect<void, NotFound | Internal>;
  readonly pending: (
    after: string
  ) => Effect.Effect<readonly Pending[], Internal>;
  readonly snapshotChanged: Latch.Latch;
  readonly operationOn: <K extends Subject>(
    resource: K,
    name: string
  ) => Effect.Effect<Option.Option<OperationOn<K>>, Internal>;
}

export class Store extends Context.Service<Store, Interface>()(
  "@clankerbox/server/Store"
) {}

export const forPending = (
  store: Interface,
  each: (pending: Pending) => Effect.Effect<void, Internal>
) =>
  Effect.gen(function* () {
    let after = "";

    for (;;) {
      const batch = yield* store.pending(after);

      if (batch.length === 0) {
        return;
      }

      for (const work of batch) {
        yield* each(work);
        after = work.operation.id;
      }
    }
  });

export const readUntil = <A, E>(
  store: Pick<Interface, "watch">,
  read: Effect.Effect<A, E>,
  waitFor: (found: A, written: Watch) => Effect.Effect<void> | undefined,
  within?: Duration.Duration
): Effect.Effect<A, E> => {
  const wait = Effect.scoped(
    Effect.gen(function* () {
      const written = yield* store.watch;

      for (;;) {
        const found = yield* read;
        const next = waitFor(found, written);

        if (next === undefined) {
          return found;
        }

        yield* next;
      }
    })
  );

  return within === undefined
    ? wait
    : Effect.timeoutOrElse(wait, { duration: within, orElse: () => read });
};
