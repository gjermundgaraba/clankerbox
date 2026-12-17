import { Http } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Effect } from "effect";

import { Hosts, listed } from "../hosts.ts";
import { Machines } from "../machines.ts";
import { Snapshots } from "../snapshots.ts";

const app = Action.implement(
  Http.actions,
  Effect.gen(function* () {
    const machines = yield* Machines;
    const snapshots = yield* Snapshots;
    const hosts = yield* Hosts;

    return {
      listMachines: machines.list,
      getMachine: ({ id, holdSeconds }) => machines.get(id, holdSeconds),
      createMachine: (request) => machines.create(request),
      startMachine: ({ id }) => machines.start(id),
      stopMachine: ({ id }) => machines.stop(id),
      resizeMachine: machines.resize,
      deleteMachine: ({ id }) => machines.delete(id),
      createSnapshot: snapshots.create,
      lookupSnapshotRequest: ({ requestId }) => snapshots.lookup(requestId),
      listSnapshots: () => snapshots.list,
      getSnapshot: ({ id }) => snapshots.get(id),
      getSnapshotOperation: ({ id, holdSeconds }) =>
        snapshots.operation(id, holdSeconds),
      deleteSnapshot: ({ id }) => snapshots.delete(id),
      listHosts: () =>
        Effect.map(hosts.reachAll, (reached) => reached.map(listed)),
      getCapacity: () => machines.capacity,
      execMachine: machines.exec,
    };
  })
);

export const routes = ActionHttp.layer(Http, [app]);
