import { relaySession, sessionRoute } from "@clankerbox/serving";
import { Http, NotFound } from "@gjermundgaraba/clankerbox-sdk";
import { session } from "@gjermundgaraba/clankerbox-sdk/session-http";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Effect, Layer, Option } from "effect";

import { hold } from "../driver.ts";
import { Hosts, listed } from "../hosts.ts";
import { Machines } from "../machines.ts";
import { Snapshots } from "../snapshots.ts";
import { Store } from "../store.ts";

const app = Action.implement(
  Http.actions,
  Effect.gen(function* () {
    const machines = yield* Machines;
    const snapshots = yield* Snapshots;
    const hosts = yield* Hosts;
    const store = yield* Store;

    return {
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
      getOperation: Effect.fn("getOperation")(function* ({ id, holdSeconds }) {
        const command = store.findCommand(id);
        const first = yield* command;

        const missing = () =>
          new NotFound({ id, message: `no operation ${id}` });

        if (Option.isSome(first)) {
          if (holdSeconds === undefined || first.value.status !== "pending") {
            return first.value;
          }

          yield* hold(
            store,
            "machine",
            first.value.machine.id,
            command,
            (op) => op.status !== "pending",
            holdSeconds
          );

          const result = yield* Effect.fromOption(yield* command, missing);

          if (result.status !== "pending") {
            return result;
          }

          const current = yield* Effect.option(machines.get(result.machine.id));

          return Option.isSome(current) && current.value.phase === "waiting"
            ? { ...result, machine: current.value }
            : result;
        }

        const build = store.findSnapshotOperation(id);
        yield* hold(
          store,
          "snapshotOperation",
          id,
          build,
          (op) => op.status !== "building",
          holdSeconds
        );

        return yield* Effect.fromOption(yield* build, missing);
      }),
      deleteSnapshot: ({ id }) => snapshots.delete(id),
      listHosts: () =>
        Effect.map(hosts.reachAll, (reached) => reached.map(listed)),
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
