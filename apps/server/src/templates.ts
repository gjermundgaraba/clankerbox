import { newId } from "@clankerbox/host-contract/traits";
import {
  buildId,
  buildRests,
  builtFrom,
  Conflict,
  Internal,
  keptBuilds,
  Missing,
  NotFound,
  withClass,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Answered,
  Build,
  BuildRequest,
  Declared,
  Template,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  Array as Arr,
  Cause,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Result,
} from "effect";
import type { Scope } from "effect";

import { heldCopy } from "./checkpoint-chart.ts";
import type { CheckpointRow } from "./checkpoint-chart.ts";
import { Checkpoints } from "./checkpoints.ts";
import { apart, hold } from "./driver.ts";
import type { MachineRow } from "./machine-chart.ts";
import { Machines } from "./machines.ts";
import { Store } from "./store.ts";
import type { BuildRow, TemplateRow } from "./store.ts";

export interface Interface {
  readonly list: Effect.Effect<readonly Template[], Internal>;
  readonly get: (
    id: string,
    holdSeconds?: number
  ) => Effect.Effect<Template, Declared<"getTemplate">>;
  readonly build: (
    request: BuildRequest
  ) => Effect.Effect<Build, Answered<"buildTemplate">>;
  readonly delete: (
    id: string
  ) => Effect.Effect<null, Declared<"deleteTemplate">>;
}

export class Templates extends Context.Service<Templates, Interface>()(
  "@clankerbox/server/Templates"
) {}

const noTemplate = (id: string) =>
  new NotFound({ message: `no template ${id}`, id });

const shownBuild = (
  template: TemplateRow,
  row: BuildRow,
  records: readonly CheckpointRow[]
): Build => {
  const id = buildId(template.name, row.number);

  const held = heldCopy(records, id, row.host);

  const lost =
    held?.state === "ready"
      ? undefined
      : (held?.error ??
        new Missing({
          message: `host ${row.host} no longer holds build ${id}'s copy`,
        }));

  const error = row.phase === "ready" ? lost : row.error;

  return {
    id,
    createdAt: row.createdAt,
    phase: row.phase,
    host: row.host,
    ...(error === undefined ? {} : { error }),
    base: row.base,
    ...withClass(row),
    ...(row.setupTimeoutSeconds === undefined
      ? {}
      : { setupTimeoutSeconds: row.setupTimeoutSeconds }),
    ...(row.tailnet ? { tailnet: true } : {}),
  };
};

type Facts = Pick<
  BuildRow,
  | "base"
  | "cpu"
  | "ramMib"
  | "diskGib"
  | "setupTimeoutSeconds"
  | "tailnet"
  | "host"
  | "builder"
>;

const shown = (
  row: TemplateRow,
  records: readonly CheckpointRow[]
): Template => {
  const builds = row.builds.map((each) => shownBuild(row, each, records));

  return {
    id: row.name,
    createdAt: row.createdAt,
    builds,
    ...builtFrom(builds),
  };
};

const building = ({ builds }: TemplateRow) =>
  builds.find(({ phase }) => phase === "building");

const stillBuilding = (name: string, running: BuildRow, then: string) =>
  new Conflict({
    message: `template ${name} is building ${buildId(name, running.number)}: ${then} once that ends`,
    id: name,
  });

const revised = (
  row: TemplateRow,
  number: number,
  patch: Partial<BuildRow>
): Option.Option<TemplateRow> =>
  row.builds.some((each) => each.number === number)
    ? Option.some({
        ...row,
        builds: Arr.map(row.builds, (each) =>
          each.number === number ? { ...each, ...patch } : each
        ),
      })
    : Option.none();

const ended = (
  row: TemplateRow,
  number: number,
  end: Pick<BuildRow, "phase" | "error" | "host">
): Option.Option<TemplateRow> =>
  Option.flatMap(revised(row, number, end), ({ builds }) => {
    const ready = new Set(
      builds.filter(({ phase }) => phase === "ready").slice(-keptBuilds)
    );

    const kept = builds.filter(
      (each) => each.number === number || ready.has(each)
    );

    return Arr.isReadonlyArrayNonEmpty(kept)
      ? Option.some({ ...row, builds: kept })
      : Option.none();
  });

const begun =
  (name: string, asked: Facts, now: DateTime.Utc) =>
  (
    found: Option.Option<TemplateRow>,
    lastBuild: number
  ): Result.Result<TemplateRow, Conflict> => {
    const before = Option.getOrUndefined(found);
    const running = before === undefined ? undefined : building(before);

    if (running !== undefined) {
      return Result.fail(stillBuilding(name, running, "build it again"));
    }

    return Result.succeed({
      name,
      createdAt: before?.createdAt ?? now,
      builds: Arr.append(before?.builds ?? [], {
        ...asked,
        number: lastBuild + 1,
        createdAt: now,
        phase: "building",
        error: undefined,
      }),
    });
  };

export const make: Effect.Effect<
  Interface,
  Internal,
  Store | Machines | Checkpoints | Scope.Scope
> = Effect.gen(function* () {
  const store = yield* Store;
  const machines = yield* Machines;
  const checkpoints = yield* Checkpoints;
  const scope = yield* Effect.scope;

  const revising = (
    name: string,
    number: number,
    revise: (row: TemplateRow) => Option.Option<TemplateRow>
  ) =>
    store
      .advanceTemplate(name, (found) =>
        Result.fromOption(
          Option.flatMap(found, revise),
          () =>
            new Cause.NoSuchElementError(
              `template ${name} holds no build ${buildId(name, number)}`
            )
        )
      )
      .pipe(Effect.catchTag("NoSuchElementError", Effect.die));

  const hostOf = ({ builder, host }: BuildRow) =>
    builder === undefined
      ? Effect.succeed(host)
      : Effect.map(store.findMachine(builder), (found) =>
          Option.match(found, {
            onNone: () => host,
            onSome: (on) => on.host,
          })
        );

  const ending = (
    name: string,
    begin: BuildRow,
    end: Pick<BuildRow, "phase" | "error">
  ) =>
    Effect.flatMap(hostOf(begin), (host) =>
      revising(name, begin.number, (row) =>
        ended(row, begin.number, { ...end, host })
      )
    );

  const following = (row: TemplateRow) => {
    const running = building(row);

    return running === undefined
      ? Effect.succeed(row)
      : Effect.map(hostOf(running), (host) => ({
          ...row,
          builds: Arr.map(row.builds, (each) =>
            each === running ? { ...each, host } : each
          ),
        }));
  };

  const discarded = (builder: string) =>
    machines.delete(builder).pipe(
      Effect.catchTag("NotFound", () => Effect.void),
      Effect.catch((error) =>
        Effect.logWarning(
          `couldn't delete builder ${builder}: ${error.message}`
        )
      )
    );

  const tidied = Effect.gen(function* () {
    const recorded = yield* store.checkpoints;

    const live = new Set(
      (yield* store.templates).flatMap(({ name, builds }) =>
        builds.flatMap(({ number, phase }) =>
          phase === "failed" ? [] : [buildId(name, number)]
        )
      )
    );

    for (const { name, build } of recorded) {
      if (build !== undefined && !live.has(build)) {
        yield* checkpoints.discard(name);
      }
    }
  });

  const run = (name: string, begin: BuildRow, builder: string) =>
    Effect.gen(function* () {
      const id = buildId(name, begin.number);

      const atRest = Effect.flatMap(machines.rest(builder), (resting) =>
        Effect.fromOption(
          resting,
          () =>
            new Internal({
              message: `build ${id}'s builder went before its setup ended`,
            })
        )
      );

      yield* atRest;
      yield* machines.stop(builder);
      yield* atRest;

      yield* checkpoints.copy(builder, id);
    }).pipe(
      Effect.matchCauseEffect({
        onSuccess: () =>
          ending(name, begin, { phase: "ready", error: undefined }),
        onFailure: (cause) => {
          const error = Cause.findError(cause);
          const id = buildId(name, begin.number);

          return Result.isSuccess(error)
            ? ending(name, begin, { phase: "failed", error: error.success })
            : Effect.andThen(
                Effect.logError(`build ${id} died:\n${Cause.pretty(cause)}`),
                ending(name, begin, {
                  phase: "failed",
                  error: new Internal({
                    message: `build ${id} ended in a fault of the control plane's, which its log holds`,
                  }),
                })
              );
        },
      }),
      Effect.ensuring(discarded(builder)),
      Effect.andThen(tidied),
      Effect.catchCause((cause) =>
        Effect.logError(
          `couldn't record how build ${buildId(name, begin.number)} ended:\n${Cause.pretty(cause)}`
        )
      )
    );

  const build = (request: BuildRequest) =>
    Effect.gen(function* () {
      const { template: name, setup, ...base } = request;
      const before = Option.getOrUndefined(yield* store.findTemplate(name));
      const running = before === undefined ? undefined : building(before);

      if (running !== undefined) {
        return yield* stillBuilding(name, running, "build it again");
      }

      const builder = `building-${newId().slice(0, 16)}`;

      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const made: MachineRow = yield* machines.build({
            ...base,
            id: builder,
            setup,
          });

          const row = yield* store
            .advanceTemplate(
              name,
              begun(
                name,
                {
                  base: made.base,
                  cpu: made.cpu,
                  ramMib: made.ramMib,
                  diskGib: made.diskGib,
                  setupTimeoutSeconds: setup.timeoutSeconds,
                  tailnet: made.tailnet,
                  host: made.host,
                  builder,
                },
                yield* DateTime.now
              )
            )
            .pipe(Effect.onError(() => discarded(builder)));

          const begin = Arr.lastNonEmpty(row.builds);

          yield* Effect.forkIn(
            Effect.interruptible(
              apart({ template: name, build: buildId(name, begin.number) })(
                run(name, begin, builder)
              )
            ),
            scope
          );

          return shownBuild(row, begin, []);
        })
      );
    });

  const remove = (name: string) =>
    Effect.andThen(
      store.advanceTemplate(
        name,
        (found): Result.Result<"removed", NotFound | Conflict> => {
          if (Option.isNone(found)) {
            return Result.fail(noTemplate(name));
          }

          const running = building(found.value);

          return running === undefined
            ? Result.succeed("removed")
            : Result.fail(stillBuilding(name, running, "delete it"));
        }
      ),
      Effect.as(tidied, null)
    );

  for (const row of yield* store.templates) {
    const running = building(row);

    if (running !== undefined) {
      yield* ending(row.name, running, {
        phase: "failed",
        error: new Internal({
          message: `the control plane restarted during build ${buildId(row.name, running.number)}, which ended it`,
        }),
      });
    }
  }

  for (const found of yield* store.machines) {
    if (found.source.kind === "build") {
      yield* discarded(found.name);
    }
  }

  yield* tidied;

  return {
    list: Effect.gen(function* () {
      const records = yield* store.checkpoints;

      const rows = yield* Effect.forEach(yield* store.templates, following);

      return rows.map((row) => shown(row, records));
    }).pipe(Effect.withSpan("Templates.list")),
    get: Effect.fn("Templates.get")(function* (id, holdSeconds) {
      yield* hold(
        store,
        "template",
        id,
        store.findTemplate(id),
        (found) => found.builds.every(buildRests),
        holdSeconds
      );

      const found = yield* store.findTemplate(id);

      if (Option.isNone(found)) {
        return yield* noTemplate(id);
      }

      return shown(yield* following(found.value), yield* store.checkpoints);
    }),
    build: Effect.fn("Templates.build")(build),
    delete: Effect.fn("Templates.delete")(remove),
  } satisfies Interface;
});

export const layer: Layer.Layer<
  Templates,
  Internal,
  Store | Machines | Checkpoints
> = Layer.effect(Templates, make);
