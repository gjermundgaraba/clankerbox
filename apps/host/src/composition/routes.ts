import { HostHttp, HostSession, memberPath } from "@clankerbox/host-contract";
import { sessionRoute } from "@clankerbox/serving";
import { version } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { Operations } from "../operations.ts";
import { Runtime, stateIn } from "../runtime.ts";
import type { HostSettings } from "../settings.ts";

type Served = Pick<HostSettings, "id">;

const app = (config: Served) =>
  Action.implement(
    HostHttp.actions,
    Effect.gen(function* () {
      const operations = yield* Operations;
      const runtime = yield* Runtime;

      return {
        readHost: ({ sizes }) => {
          const unsizable =
            sizes === undefined ? undefined : runtime.checkSize(sizes);

          return Effect.succeed({
            id: config.id,
            ...(runtime.shared === undefined
              ? {}
              : { storageScope: runtime.shared.scope }),
            traits: runtime.traits,
            version,
            runtimeVersion: runtime.version,
            ...(unsizable === undefined ? {} : { unsizable }),
            baseSources: operations.baseSources,
            boot: operations.boot,
          });
        },
        checkClone: operations.checkClone,
        readMachines: ({ machines }) =>
          Effect.map(operations.read(machines), (observed) =>
            machines.map(({ name }) => ({
              name,
              state: stateIn(observed, { name }),
            }))
          ),
        readSizes: ({ target, knownDisk, purpose }) =>
          operations.sizes(target, knownDisk, purpose),
        readCapacity: ({ machines }) => operations.capacity(machines),
        runOperation: operations.run,
        waitOperation: ({ id }) => operations.wait(id),
        cancelOperation: ({ id }) => operations.cancel(id),
        collectOperation: ({ id }) => operations.collect(id),
      };
    })
  );

const encodeForbidden = Schema.encodeSync(Action.Forbidden);

const addressedTo = (id: string) =>
  HttpRouter.middleware((handle) =>
    Effect.flatMap(HttpRouter.params, ({ member }) =>
      member === id
        ? handle
        : Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              encodeForbidden(
                new Action.Forbidden({
                  message: `this host is ${id}; its entry in the config must use that ID`,
                })
              ),
              { status: 403 }
            )
          )
    )
  );

export const routes = (config: Served) =>
  Layer.merge(
    ActionHttp.layer(HostHttp, [app(config)]),
    sessionRoute(HostSession, ({ machine }, accept) =>
      Operations.use((operations) => operations.session(machine, accept))
    )
  ).pipe(
    Layer.provide(addressedTo(config.id).layer),
    Layer.updateService(HttpRouter.HttpRouter, (router) =>
      router.prefixed(memberPath(":member"))
    )
  );
