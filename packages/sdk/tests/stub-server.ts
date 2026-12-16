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

import { Http, NotFound, RuntimeName, versionHeader } from "../src/index.ts";
import type {
  actionsByName,
  Answered,
  Client,
  Machine,
  Build,
  ExecRequest,
  CreateRequest,
  Phase,
} from "../src/index.ts";

const stubRuntime = RuntimeName.make("stub");

export const machine = (id: string, fields?: Partial<Machine>): Machine => ({
  id,
  runtime: stubRuntime,
  createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
  base: "ubuntu",
  cpu: 1,
  ramMib: 1024,
  diskGib: 10,
  state: "running",
  desired: "running",
  phase: "settled",
  boots: 1,
  ...fields,
});

export const build = (id: string, fields?: Partial<Build>): Build => ({
  id,
  createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
  phase: "ready",
  host: "stub",
  base: "ubuntu",
  cpu: 1,
  ramMib: 1024,
  diskGib: 10,
  ...fields,
});

type Step = Phase | Partial<Machine> | "gone" | "down" | "cut";

type Replies = {
  readonly [N in Client.ServerAction]?: Effect.Effect<
    (typeof actionsByName)[N]["success"]["Type"],
    Answered<N>
  >;
};

export interface StubServerOptions {
  readonly replies?: Replies;
  readonly answerAfter?: Partial<
    Record<Client.ServerAction, Duration.Duration>
  >;
}

export const stubServer = (options: StubServerOptions = {}) => {
  const creates: CreateRequest[] = [];
  const execs: ExecRequest[] = [];
  const calls: Client.ServerAction[] = [];
  const versions: Array<string | null> = [];
  const holds: Array<number | undefined> = [];
  const scripts = new Map<string, Step[]>();
  let replyLost: "down" | "cut" | undefined;

  const read = (id: string): Effect.Effect<Machine, NotFound> =>
    Effect.suspend(() => {
      const steps = scripts.get(id);
      const step = steps && steps.length > 1 ? steps.shift() : steps?.[0];

      if (step === undefined) {
        return Effect.die(`unscripted getMachine for ${id}`);
      }

      if (step === "gone") {
        return Effect.fail(new NotFound({ id, message: `no machine ${id}` }));
      }

      if (step === "down" || step === "cut") {
        replyLost = step;

        return Effect.succeed(machine(id));
      }

      return Effect.succeed(
        machine(id, Predicate.isString(step) ? { phase: step } : step)
      );
    });

  const reply = <N extends Client.ServerAction>(
    name: N,
    fallback?: Replies[N]
  ): Effect.Effect<
    (typeof actionsByName)[N]["success"]["Type"],
    Answered<N>
  > => {
    calls.push(name);

    const answer =
      options.replies?.[name] ?? fallback ?? Effect.die(`unscripted ${name}`);

    return Effect.andThen(
      Effect.sleep(options.answerAfter?.[name] ?? Duration.zero),
      answer
    );
  };

  const app = Action.implement(Http.actions, {
    listMachines: () => reply("listMachines"),
    getMachine: ({ id, holdSeconds }) => {
      holds.push(holdSeconds);

      return reply("getMachine", read(id));
    },
    createMachine: (request) => {
      creates.push(request);

      return reply("createMachine");
    },
    startMachine: () => reply("startMachine"),
    stopMachine: () => reply("stopMachine"),
    resizeMachine: () => reply("resizeMachine"),
    deleteMachine: () => reply("deleteMachine"),
    execMachine: (request) => {
      execs.push(request);

      return reply("execMachine");
    },
    buildTemplate: () => reply("buildTemplate"),
    listTemplates: () => reply("listTemplates"),
    getTemplate: ({ holdSeconds }) => {
      holds.push(holdSeconds);

      return reply("getTemplate");
    },
    deleteTemplate: () => reply("deleteTemplate"),
    listHosts: () => reply("listHosts"),
    getCapacity: () => reply("getCapacity"),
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
    execs,
    calls,
    versions,
    holds,
    script: (id: string, steps: readonly Step[]) => {
      scripts.set(id, [...steps]);
    },
    handler: async (
      request: Request,
      context?: Context.Context<never>
    ): Promise<Response> => {
      versions.push(request.headers.get(versionHeader));

      const response = await web.handler(request, context);

      const lost = replyLost;

      replyLost = undefined;

      if (lost === "cut") {
        return new Response(null, { status: 503 });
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
