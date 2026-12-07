import type { HostInfo } from "@clankerbox/host-contract";
import { newId, stopsBeforeCapture } from "@clankerbox/host-contract/traits";
import {
  buildId,
  builtFrom,
  Conflict,
  Internal,
  keptBuilds,
  Missing,
  NotFound,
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
  Ref,
  Result,
} from "effect";
import type { Scope } from "effect";

import { heldCopy } from "./checkpoint-chart.ts";
import type { CheckpointRow } from "./checkpoint-chart.ts";
import { Checkpoints } from "./checkpoints.ts";
import { apart } from "./driver.ts";
import { Hosts } from "./hosts.ts";
import { Machines } from "./machines.ts";
import { placing } from "./placement.ts";
import { Store } from "./store.ts";
import type { BuildRow, TemplateRow } from "./store.ts";
import { Tailnet, unserved } from "./tailnet.ts";

export interface Interface {
  readonly list: Effect.Effect<readonly Template[], Internal>;
  readonly get: (
    id: string
  ) => Effect.Effect<Template, Declared<"getTemplate">>;
  readonly build: (
    request: BuildRequest
  ) => Effect.Effect<Build, Answered<"buildTemplate">>;
  readonly delete: (
    id: string
  ) => Effect.Effect<void, Declared<"deleteTemplate">>;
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
    cpu: row.cpu,
    ramMib: row.ramMib,
    diskGib: row.diskGib,
    ...(row.setupTimeoutSeconds === undefined
      ? {}
      : { setupTimeoutSeconds: row.setupTimeoutSeconds }),
    ...(row.tailnet ? { tailnet: true } : {}),
  };
};

type Facts = Pick<
  BuildRow,
  "base" | "cpu" | "ramMib" | "diskGib" | "setupTimeoutSeconds" | "tailnet"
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
  end: Pick<BuildRow, "phase" | "error">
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
  (name: string, asked: Facts, host: HostInfo, now: DateTime.Utc) =>
  (
    found: Option.Option<TemplateRow>,
    lastBuild: number
  ): Result.Result<TemplateRow, Conflict> => {
    const before = Option.getOrUndefined(found);
    const running = before === undefined ? undefined : building(before);

    if (running !== undefined) {
      return Result.fail(
        new Conflict({
          message: `template ${name} is building ${buildId(name, running.number)}: build it again once that ends`,
          id: name,
        })
      );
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
        host: host.id,
      }),
    });
  };

export const make: Effect.Effect<
  Interface,
  Internal,
  Store | Hosts | Machines | Checkpoints | Scope.Scope
> = Effect.gen(function* () {
  const store = yield* Store;
  const hosts = yield* Hosts;
  const machines = yield* Machines;
  const checkpoints = yield* Checkpoints;
  const scope = yield* Effect.scope;
  const tailnet = yield* Effect.serviceOption(Tailnet);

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

  const ending = (
    name: string,
    number: number,
    end: Pick<BuildRow, "phase" | "error">
  ) => revising(name, number, (row) => ended(row, number, end));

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

  const run = (
    name: string,
    number: number,
    asked: Facts,
    script: string,
    placed: Arr.NonEmptyReadonlyArray<HostInfo>
  ) =>
    Effect.gen(function* () {
      const { setupTimeoutSeconds: timeoutSeconds, ...spec } = asked;
      const id = buildId(name, number);
      const builder = `building-${newId().slice(0, 16)}`;

      const deleted = machines.delete(builder).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
        Effect.catch((error) =>
          Effect.logWarning(
            `couldn't delete build ${id}'s builder ${builder}: ${error.message}`
          )
        )
      );

      const atRest = Effect.flatMap(machines.rest(builder), (resting) =>
        Effect.fromOption(
          resting,
          () =>
            new Internal({
              message: `build ${id}'s builder went before its setup ended`,
            })
        )
      );

      const lastSent = yield* Ref.make(Arr.headNonEmpty(placed));

      const sending = (host: HostInfo) =>
        Effect.andThen(
          Ref.set(lastSent, host),
          revising(name, number, (row) =>
            revised(row, number, { host: host.id })
          )
        ).pipe(Effect.asVoid);

      yield* Effect.gen(function* () {
        yield* machines.build(
          builder,
          {
            ...spec,
            setup: {
              script,
              ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
            },
          },
          placed,
          sending
        );

        yield* atRest;

        const host = yield* Ref.get(lastSent);

        if (stopsBeforeCapture(host.traits)) {
          yield* machines.stop(builder);
          yield* atRest;
        }

        yield* checkpoints.copy(builder, id);
      }).pipe(Effect.ensuring(deleted));
    }).pipe(
      Effect.matchCauseEffect({
        onSuccess: () =>
          ending(name, number, { phase: "ready", error: undefined }),
        onFailure: (cause) => {
          const error = Cause.findError(cause);
          const id = buildId(name, number);

          return Result.isSuccess(error)
            ? ending(name, number, { phase: "failed", error: error.success })
            : Effect.andThen(
                Effect.logError(`build ${id} died:\n${Cause.pretty(cause)}`),
                ending(name, number, {
                  phase: "failed",
                  error: new Internal({
                    message: `build ${id} ended in a fault of the control plane's, which its log holds`,
                  }),
                })
              );
        },
      }),
      Effect.andThen(tidied),
      Effect.catchCause((cause) =>
        Effect.logError(
          `couldn't record how build ${buildId(name, number)} ended:\n${Cause.pretty(cause)}`
        )
      )
    );

  const build = (request: BuildRequest) =>
    Effect.gen(function* () {
      const {
        template: name,
        base,
        cpu,
        ramMib,
        diskGib,
        host: on,
        runtime,
      } = request;

      const refused = unserved(request.tailnet, tailnet);

      if (refused !== undefined) {
        return yield* refused;
      }

      const asked = {
        base,
        cpu,
        ramMib,
        diskGib,
        setupTimeoutSeconds: request.setup.timeoutSeconds,
        tailnet: request.tailnet === true,
      };

      const placed = yield* Effect.fromResult(
        placing(yield* hosts.reachAll, base, runtime, {
          sizes: { cpu, ramMib, diskGib },
          host: on,
          tailnet: asked.tailnet,
        })
      );

      const row = yield* store.advanceTemplate(
        name,
        begun(name, asked, Arr.headNonEmpty(placed), yield* DateTime.now)
      );

      const begin = Arr.lastNonEmpty(row.builds);

      yield* Effect.forkIn(
        apart({ template: name, build: buildId(name, begin.number) })(
          run(name, begin.number, asked, request.setup.script, placed)
        ),
        scope
      );

      return shownBuild(row, begin, []);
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
            : Result.fail(
                new Conflict({
                  message: `template ${name} is building ${buildId(name, running.number)}: delete it once that ends`,
                  id: name,
                })
              );
        }
      ),
      tidied
    );

  for (const row of yield* store.templates) {
    const running = building(row);

    if (running !== undefined) {
      yield* ending(row.name, running.number, {
        phase: "failed",
        error: new Internal({
          message: `the control plane restarted during build ${buildId(row.name, running.number)}, which ended it`,
        }),
      });
    }
  }

  yield* tidied;

  return {
    list: Effect.gen(function* () {
      const records = yield* store.checkpoints;

      return (yield* store.templates).map((row) => shown(row, records));
    }).pipe(Effect.withSpan("Templates.list")),
    get: Effect.fn("Templates.get")(function* (id) {
      const found = yield* store.findTemplate(id);

      if (Option.isNone(found)) {
        return yield* noTemplate(id);
      }

      return shown(found.value, yield* store.checkpoints);
    }),
    build: Effect.fn("Templates.build")(build),
    delete: Effect.fn("Templates.delete")(remove),
  } satisfies Interface;
});

export const layer: Layer.Layer<
  Templates,
  Internal,
  Store | Hosts | Machines | Checkpoints
> = Layer.effect(Templates, make);
