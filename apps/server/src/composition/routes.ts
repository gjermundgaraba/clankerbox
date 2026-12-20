import { relaySession, sessionRoute } from "@clankerbox/serving";
import { Http, NotFound } from "@gjermundgaraba/clankerbox-sdk";
import { session } from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Effect, Layer } from "effect";

import { Endpoints } from "../endpoints.ts";
import { listHosts } from "../fleet.ts";
import { Hosts } from "../hosts.ts";
import { Machines } from "../machines.ts";
import { readOperation } from "../operation-read.ts";
import { Snapshots } from "../snapshots.ts";
import { Store } from "../store.ts";

const app = Action.implement(
  Http.actions,
  Effect.gen(function* () {
    const machines = yield* Machines;
    const endpoints = yield* Endpoints;
    const snapshots = yield* Snapshots;
    const hosts = yield* Hosts;
    const store = yield* Store;

    return {
      publishEndpoint: endpoints.publish,
      listEndpoints: endpoints.list,
      unpublishEndpoint: endpoints.unpublish,
      listMachines: machines.list,
      getMachine: ({ id, holdSeconds }) => machines.get(id, holdSeconds),
      createMachine: (request) => machines.create(request),
      holdMachine: store.holdMachine,
      promoteTerminalHold: machines.promoteTerminalHold,
      renewHold: store.renewHold,
      releaseHold: store.releaseHold,
      startMachine: machines.start,
      retryMachine: machines.retry,
      stopMachine: machines.stop,
      resizeMachine: machines.resize,
      deleteMachine: machines.delete,
      createSnapshot: snapshots.create,
      saveHooks: store.saveHooks,
      getHooks: ({ id }) => store.getHooks(id),
      lookupRequest: Effect.fn("lookupRequest")(function* ({ requestId }) {
        const receipt = yield* Effect.fromOption(
          yield* store.findReceipt(requestId),
          () =>
            new NotFound({
              id: requestId,
              message: `no receipt for request ${requestId}; it may still have run`,
            })
        );

        return receipt.operation;
      }),
      listSnapshots: () => snapshots.list,
      getSnapshot: ({ id }) => snapshots.get(id),
      getOperation: ({ id, holdSeconds }) =>
        readOperation(store, hosts, id, holdSeconds),
      deleteSnapshot: ({ id }) => snapshots.delete(id),
      listHosts: () => listHosts(store, hosts),
      getCapacity: () => machines.capacity,
    };
  })
);

export const routes = Layer.merge(
  ActionHttp.layer(Http, [app]),
  sessionRoute(session, ({ id }, accept) =>
    Machines.use((machines) =>
      Effect.flatMap(machines.session(id), (host) => relaySession(host, accept))
    )
  )
);
