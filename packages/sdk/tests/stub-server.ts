import { setTimeout as sleep } from "node:timers/promises";

import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Predicate,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import type { HttpClient } from "effect/http";

import {
  Http,
  isResting,
  isUndone,
  labelledWith,
  NotBuilt,
  NotFound,
  NotOffered,
  RuntimeName,
  version,
  versionHeader,
} from "../src/index.ts";
import type {
  SnapshotOperation,
  MachineOperation,
  OperationResult,
  SnapshotRequest,
  SnapshotInfo,
  CapacityReport,
  Client,
  CreateRequest,
  Answered,
  Hooks,
  Host,
  SavedHooks,
  Machine,
  Phase,
  Snapshot,
} from "../src/index.ts";

export type Step<Row, Stage> = Stage | Partial<Row> | "gone" | "down" | "cut";

type MachineStep = Step<Machine, Phase>;

export type BuildStep = Step<SnapshotOperation, SnapshotOperation["status"]>;

export interface StubServerOptions {
  readonly bases?: readonly string[];
  readonly runtimeVersion?: string;
  readonly hosts?: readonly Host[];
  readonly capacity?: CapacityReport;
  readonly machines?: readonly Machine[];
  readonly snapshots?: readonly Snapshot[];
  readonly operations?: readonly SnapshotOperation[];
  readonly savedCreate?: MachineOperation;
  readonly refuse?: {
    readonly [N in Client.ServerAction]?: Answered<N>;
  };
  readonly answerAfter?: {
    readonly [N in Client.ServerAction]?: Duration.Duration;
  };
}

const stubRuntime = RuntimeName.make("stub");

export const machine = (id: string, fields?: Partial<Machine>): Machine => ({
  id,
  runtime: stubRuntime,
  createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
  origin: { type: "snapshot", name: "web" },
  platform: "linux",
  cpu: 1,
  memoryMiB: 1024,
  diskGiB: 10,
  state: "running",
  desired: "running",
  phase: "settled",
  boots: 1,
  ...fields,
});

export const operation = (
  id: string,
  fields?: Partial<SnapshotOperation>
): SnapshotOperation => ({
  id,
  name: "web",
  createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
  status: "published",
  step: "publish",
  cleanupPending: false,
  ...fields,
});

export const snapshot = (
  name: string,
  fields?: Omit<Snapshot, "name">
): Snapshot => ({
  name,
  ...(fields ?? {
    current: {
      createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
      origin: { type: "base", name: "ubuntu" },
      platform: "linux",
      cpu: 1,
      memoryMiB: 1024,
      diskGiB: 10,
    },
  }),
});

const nodeAnswerToARequestItsStopCut = 503;

const atRest = (row: Machine): Machine => {
  if (row.desired === "deleted") {
    return { ...row, phase: "settled" };
  }

  return {
    ...row,
    state: row.desired,
    phase: "settled",
  };
};

const nextStep = <S>(
  scripts: Map<string, readonly S[]>,
  id: string
): S | undefined => {
  const [step, ...rest] = scripts.get(id) ?? [];

  if (rest.length > 0) {
    scripts.set(id, rest);
  } else if (step !== "down" && step !== "waiting") {
    scripts.delete(id);
  }

  return step;
};

const noMachine = (id: string) =>
  new NotFound({ message: `no machine ${id}`, id });

const noSnapshot = (id: string) =>
  new NotFound({ message: `no snapshot ${id}`, id });

const unfinished = (phase: Phase) => (isResting(phase) ? "failed" : "pending");

export const stubServer = (options: StubServerOptions = {}) => {
  const bases = options.bases ?? ["ubuntu"];
  const machines = new Map<string, Machine>();
  const snapshots = new Map<string, Snapshot>();
  const commands = new Map<string, MachineOperation>();
  const receipts = new Map<string, string | SavedHooks>();
  const hooks = new Map<string, Hooks>();
  const operations = new Map<string, SnapshotOperation>();
  const outputs = new Map<string, SnapshotInfo>();
  let nextMachine = 0;
  let nextOperation = 0;
  const machineScripts = new Map<string, readonly MachineStep[]>();
  const buildScripts = new Map<string, readonly BuildStep[]>();
  const creates: CreateRequest[] = [];
  const calls: string[] = [];
  const versions: Array<string | null> = [];
  const authorizations: Array<string | null> = [];
  const holds: Array<number | undefined> = [];
  const reservations = new Set<string>();
  let replyLost: "down" | "cut" | undefined;

  for (const held of options.machines ?? []) {
    machines.set(held.id, held);
  }

  for (const held of options.snapshots ?? []) {
    snapshots.set(held.name, held);
  }

  for (const held of options.operations ?? []) {
    operations.set(held.id, held);
  }

  const consume = (holdId: string) =>
    Effect.sync(() => {
      reservations.delete(holdId);

      return null;
    });

  const recording = <N extends Client.ServerAction, A, E>(
    action: N,
    call: string,
    work: Effect.Effect<A, E>
  ): Effect.Effect<A, E | Answered<N>> =>
    Effect.suspend((): Effect.Effect<A, E | Answered<N>> => {
      const refusal: Answered<N> | undefined = options.refuse?.[action];

      calls.push(call);

      const answer: Effect.Effect<A, E | Answered<N>> =
        refusal === undefined ? work : Effect.fail(refusal);

      return Effect.andThen(
        Effect.sleep(options.answerAfter?.[action] ?? Duration.zero),
        answer
      );
    });

  const find = (id: string) => {
    const found = machines.get(id);

    return found === undefined
      ? Effect.fail(noMachine(id))
      : Effect.succeed(found);
  };

  const findMade = (id: string) =>
    Effect.filterOrFail(
      find(id),
      (found) => !isUndone(found),
      () => noMachine(id)
    );

  const writeMachine = (row: Machine) => {
    machines.set(row.id, row);

    return row;
  };

  const restingMachine = (row: Machine): Effect.Effect<Machine, NotFound> => {
    if (row.phase !== "observing") {
      return Effect.succeed(row);
    }

    if (row.desired === "deleted") {
      machines.delete(row.id);

      return Effect.fail(noMachine(row.id));
    }

    return Effect.succeed(writeMachine(atRest(row)));
  };

  const readMachine = (id: string): Effect.Effect<Machine, NotFound> => {
    const step = nextStep(machineScripts, id);

    return Effect.flatMap(find(id), (found) => {
      if (step === undefined) {
        return restingMachine(found);
      }

      if (step === "down" || step === "cut") {
        replyLost = step;

        return Effect.succeed(found);
      }

      if (step === "gone") {
        machines.delete(id);

        return Effect.fail(noMachine(id));
      }

      if (step === "settled") {
        return Effect.succeed(writeMachine(atRest(found)));
      }

      return Effect.succeed(
        writeMachine(
          Predicate.isString(step)
            ? { ...found, phase: step }
            : { ...found, ...step }
        )
      );
    });
  };

  const readOperation = (
    id: string
  ): Effect.Effect<SnapshotOperation, NotFound> =>
    Effect.gen(function* () {
      const found = operations.get(id);
      const step = nextStep(buildScripts, id) ?? "published";

      if (found === undefined || step === "gone") {
        return yield* new NotFound({ message: `no operation ${id}`, id });
      }

      if (step === "down" || step === "cut") {
        replyLost = step;

        return found;
      }

      if (found.status !== "building") {
        return found;
      }

      const row = Predicate.isString(step)
        ? { ...found, status: step }
        : { ...found, ...step };

      operations.set(id, row);
      const previous = snapshots.get(row.name);

      if (previous?.building === id && row.status !== "building") {
        const current =
          row.status === "published" ? outputs.get(id) : previous.current;

        if (current === undefined) {
          snapshots.delete(row.name);
        } else {
          snapshots.set(row.name, { name: row.name, current });
        }
      }

      return row;
    });

  const asked = (id: string, desired: Machine["desired"]) =>
    Effect.map(findMade(id), (found) =>
      found.desired === "deleted"
        ? found
        : writeMachine({ ...found, desired, phase: "observing" })
    );

  const deleted = (id: string) =>
    Effect.flatMap(find(id), (found) =>
      isUndone(found)
        ? Effect.sync(() => {
            machines.delete(id);

            return {
              ...found,
              desired: "deleted" as const,
              phase: "settled" as const,
            };
          })
        : asked(id, "deleted")
    );

  const notOffered = (base: string) =>
    new NotOffered({
      message: `no host offers ${base}: the host offers ${bases.length > 0 ? bases.join(", ") : "no bases"}`,
      base,
    });

  const cloned = (name: string) => {
    const current = snapshots.get(name)?.current;

    return current === undefined
      ? Effect.fail(
          new NotBuilt({
            message: `no usable snapshot ${name}`,
            snapshot: name,
          })
        )
      : Effect.succeed(current);
  };

  const recordCreate = ({
    snapshot: name,
    env: _env,
    ...fields
  }: CreateRequest) =>
    Effect.gen(function* () {
      const { platform } = yield* cloned(name);
      nextMachine += 1;

      return writeMachine(
        machine(`m-${nextMachine}`, {
          ...fields,
          platform,
          origin: { type: "snapshot", name },
          state: "unknown",
          phase: "observing",
        })
      );
    });

  const recordBuild = ({
    requestId,
    name,
    source,
    cpu,
    memoryMiB,
    diskGiB,
  }: SnapshotRequest & { readonly requestId: string }) =>
    Effect.gen(function* () {
      if (source.type === "base" && !bases.includes(source.name)) {
        return yield* notOffered(source.name);
      }

      const platform =
        source.type === "base"
          ? source.platform
          : (yield* cloned(source.name)).platform;

      nextOperation += 1;

      const made = operation(`op-${nextOperation}`, {
        name,
        status: "building",
      });

      operations.set(made.id, made);
      receipts.set(requestId, made.id);
      outputs.set(made.id, {
        platform,
        cpu,
        memoryMiB,
        diskGiB,
        createdAt: made.createdAt,
        origin: { type: source.type, name: source.name },
      });
      snapshots.set(name, { ...snapshots.get(name), name, building: made.id });

      return made;
    });

  const holding = <A>(
    holdSeconds: number | undefined,
    before: A | undefined,
    read: Effect.Effect<A, NotFound>,
    rests: (row: A) => boolean,
    phase: (row: A) => string
  ): Effect.Effect<A, NotFound> =>
    Effect.suspend(() => {
      holds.push(holdSeconds);

      return Effect.tap(read, (after) =>
        holdSeconds === undefined ||
        rests(after) ||
        before === undefined ||
        phase(before) !== phase(after)
          ? Effect.void
          : Effect.sleep(Duration.seconds(holdSeconds))
      );
    });

  const host: Host = {
    id: "stub",
    state: "up",
    runtime: stubRuntime,
    version,
    runtimeVersion: options.runtimeVersion ?? "0.0.0-test",
    bases,
    platform: "linux",
  };

  const accepted = <E>(
    command: MachineOperation["command"],
    requestId: string,
    work: Effect.Effect<Machine, E>
  ) =>
    Effect.map(work, (row): MachineOperation => {
      const id = `command-${commands.size + 1}`;
      const answer = { id, command, status: "pending", machine: row } as const;
      commands.set(id, answer);
      receipts.set(requestId, id);

      return answer;
    });

  const readResult = (
    id: string,
    holdSeconds?: number
  ): Effect.Effect<OperationResult, NotFound> => {
    const op = commands.get(id);

    if (op === undefined) {
      return holding(
        holdSeconds,
        operations.get(id),
        readOperation(id),
        ({ status }) => status !== "building",
        ({ status }) => status
      );
    }

    return Effect.map(
      holding(
        holdSeconds,
        machines.get(op.machine.id),
        readMachine(op.machine.id),
        ({ phase }) => isResting(phase),
        ({ phase }) => phase
      ).pipe(
        Effect.catchTag("NotFound", (error) =>
          op.command === "delete"
            ? Effect.succeed({
                ...op.machine,
                phase: "settled" as const,
                state: "missing" as const,
              })
            : Effect.fail(error)
        )
      ),
      (row): MachineOperation => ({
        ...op,
        machine: row,
        status: row.phase === "settled" ? "succeeded" : unfinished(row.phase),
        ...(row.error === undefined ? {} : { error: row.error }),
      })
    );
  };

  const app = Action.implement(Http.actions, {
    listMachines: ({ labels }) =>
      recording(
        "listMachines",
        "machine.list",
        Effect.sync(() =>
          [...machines.values()].filter((row) =>
            labelledWith(row.labels, labels)
          )
        )
      ),
    getMachine: ({ id, holdSeconds }) =>
      recording(
        "getMachine",
        "machine.get",
        holding(
          holdSeconds,
          machines.get(id),
          readMachine(id),
          ({ phase }) => isResting(phase),
          ({ phase }) => phase
        )
      ),
    createMachine: ({ requestId, ...request }) =>
      recording(
        "createMachine",
        "machine.create",
        options.savedCreate === undefined
          ? accepted(
              "create",
              requestId,
              Effect.andThen(
                Effect.sync(() => creates.push(request)),
                recordCreate(request)
              )
            )
          : Effect.succeed(options.savedCreate)
      ),
    holdMachine: () =>
      recording(
        "holdMachine",
        "machine.hold",
        Effect.sync(() => {
          const holdId = globalThis.crypto.randomUUID();
          reservations.add(holdId);

          return { holdId, lifetimeSeconds: 180 };
        })
      ),
    promoteTerminalHold: ({ holdId }) =>
      recording("promoteTerminalHold", "hold.promote", consume(holdId)),
    renewHold: () =>
      recording(
        "renewHold",
        "hold.renew",
        Effect.succeed({ lifetimeSeconds: 180 })
      ),
    releaseHold: ({ holdId }) =>
      recording("releaseHold", "hold.release", consume(holdId)),
    startMachine: ({ id, requestId }) =>
      recording(
        "startMachine",
        "machine.start",
        accepted("start", requestId, asked(id, "running"))
      ),
    retryMachine: ({ id, requestId }) =>
      recording(
        "retryMachine",
        "machine.retry",
        accepted("retry", requestId, findMade(id))
      ),
    stopMachine: ({ id, requestId }) =>
      recording(
        "stopMachine",
        "machine.stop",
        accepted("stop", requestId, asked(id, "stopped"))
      ),
    resizeMachine: ({ id, requestId, env: _env, ...sizes }) =>
      recording(
        "resizeMachine",
        "machine.resize",
        accepted(
          "resize",
          requestId,
          Effect.map(findMade(id), (found) =>
            writeMachine({ ...found, ...sizes, phase: "observing" })
          )
        )
      ),
    deleteMachine: ({ id, requestId }) =>
      recording(
        "deleteMachine",
        "machine.delete",
        accepted("delete", requestId, deleted(id))
      ),
    createSnapshot: (request) =>
      recording("createSnapshot", "snapshot.create", recordBuild(request)),
    listSnapshots: () =>
      recording(
        "listSnapshots",
        "snapshot.list",
        Effect.sync(() => [...snapshots.values()])
      ),
    saveHooks: ({ requestId, ...definition }) =>
      recording(
        "saveHooks",
        "hooks.save",
        Effect.sync(() => {
          const result = { savedHooks: definition.name };
          receipts.set(requestId, result);
          hooks.set(definition.name, definition);

          return result;
        })
      ),
    getHooks: ({ id }) =>
      recording(
        "getHooks",
        "hooks.get",
        Effect.suspend(() => {
          const found = hooks.get(id);

          return found === undefined
            ? Effect.fail(new NotFound({ message: "no such hook set", id }))
            : Effect.succeed(found);
        })
      ),
    lookupRequest: ({ requestId }) => {
      const receipt = receipts.get(requestId) ?? "";

      const result: Effect.Effect<OperationResult | SavedHooks, NotFound> =
        Predicate.isString(receipt)
          ? readResult(receipt)
          : Effect.succeed(receipt);

      return recording("lookupRequest", "request.lookup", result);
    },
    getOperation: ({ id, holdSeconds }) =>
      recording(
        "getOperation",
        commands.has(id) ? "machine.operation" : "snapshot.operation",
        readResult(id, holdSeconds)
      ),
    getSnapshot: ({ id }) =>
      recording(
        "getSnapshot",
        "snapshot.get",
        Effect.suspend(() => {
          const row = snapshots.get(id);

          return row === undefined
            ? Effect.fail(noSnapshot(id))
            : Effect.succeed(row);
        })
      ),
    deleteSnapshot: ({ id }) =>
      recording(
        "deleteSnapshot",
        "snapshot.delete",
        Effect.suspend(() =>
          snapshots.delete(id)
            ? Effect.succeed(null)
            : Effect.fail(noSnapshot(id))
        )
      ),
    listHosts: () =>
      recording(
        "listHosts",
        "host.list",
        Effect.succeed(options.hosts ?? [host])
      ),
    getCapacity: () =>
      recording(
        "getCapacity",
        "host.capacity",
        Effect.succeed(options.capacity ?? { usage: [], unreported: [] })
      ),
  });

  const routes = ActionHttp.layer(Http, [app]);

  const web = HttpRouter.toWebHandler(
    routes.pipe(Layer.provide(HttpServer.layerServices)),
    {
      disableLogger: true,
    }
  );

  return {
    creates,
    calls,
    versions,
    authorizations,
    holds,
    reservations: () => [...reservations],
    script: (id: string, steps: readonly MachineStep[]) => {
      machineScripts.set(id, steps);
    },
    scriptBuild: (id: string, steps: readonly BuildStep[]) => {
      buildScripts.set(id, steps);
    },
    held: () => [...machines.keys()],
    row: (id: string) => machines.get(id),
    routes,
    handler: async (
      request: Request,
      context?: Context.Context<never>
    ): Promise<Response> => {
      versions.push(request.headers.get(versionHeader));
      authorizations.push(request.headers.get("authorization"));

      const response = await web.handler(request, context);

      const lost = replyLost;

      replyLost = undefined;

      if (lost === "cut") {
        return new Response(null, { status: nodeAnswerToARequestItsStopCut });
      }

      if (lost === "down") {
        throw new TypeError("fetch failed", {
          cause: new Error("connect ECONNREFUSED"),
        });
      }

      return response;
    },
    dispose: async () => {
      await web.dispose();
    },
  };
};

export type StubServer = ReturnType<typeof stubServer>;

export class Silent {
  aborted = 0;
  readonly #reached = Promise.withResolvers<undefined>();
  readonly reached = Effect.promise(async () => {
    await this.#reached.promise;
  });

  arrive() {
    this.#reached.resolve(undefined);
  }
}

export interface Gateway {
  readonly gateway: number;
}

export type Endpoint =
  | StubServer
  | "down"
  | Silent
  | Gateway
  | { readonly slow: StubServer }
  | { readonly lost: StubServer };

const requestUrl = (input: string | URL | Request): URL =>
  new URL(input instanceof Request ? input.url : input);

const unanswered = async (
  silent: Silent,
  signal: AbortSignal | null | undefined
) => {
  const { promise, reject } = Promise.withResolvers<Response>();

  signal?.addEventListener("abort", () => {
    silent.aborted += 1;
    reject(new Error("aborted"));
  });

  return await promise;
};

const fetching = (
  endpoints: ReadonlyMap<string, Endpoint>,
  context: Context.Context<never>
): Layer.Layer<HttpClient.HttpClient> => {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const endpoint = endpoints.get(requestUrl(input).origin);

    if (endpoint === undefined || endpoint === "down") {
      throw new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED"),
      });
    }

    if (endpoint instanceof Silent) {
      endpoint.arrive();

      return await unanswered(endpoint, init?.signal);
    }

    if ("gateway" in endpoint) {
      return new Response(`<html><body>${endpoint.gateway}</body></html>`, {
        status: endpoint.gateway,
        headers: { "content-type": "text/html" },
      });
    }

    if ("slow" in endpoint) {
      await sleep(100);

      return await endpoint.slow.handler(new Request(input, init), context);
    }

    if ("lost" in endpoint) {
      await endpoint.lost.handler(new Request(input, init), context);

      throw new TypeError("fetch failed", {
        cause: new Error("other side closed"),
      });
    }

    return await endpoint.handler(new Request(input, init), context);
  };

  return FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
  );
};

export const transport = (
  endpoints: ReadonlyMap<string, Endpoint>
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.unwrap(
    Clock.clockWith((clock) =>
      Effect.succeed(fetching(endpoints, Context.make(Clock.Clock, clock)))
    )
  );
