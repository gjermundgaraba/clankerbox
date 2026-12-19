import { NotFound } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Duration, Effect, Option } from "effect";

import type { Interface as Hosts } from "./hosts.ts";
import { readUntil } from "./store.ts";
import type { Interface as Store } from "./store.ts";

export const readOperation = Effect.fn("getOperation")(function* (
  store: Store,
  hosts: Hosts,
  id: string,
  holdSeconds: number | undefined
) {
  let build = false;

  const read = Effect.gen(function* () {
    if (!build) {
      const command = yield* store.findCommand(id);

      if (Option.isSome(command)) {
        return command.value;
      }

      build = true;
    }

    return yield* Effect.fromOption(
      yield* store.findSnapshotOperation(id),
      () => new NotFound({ id, message: `no operation ${id}` })
    );
  });

  if (holdSeconds === undefined) {
    return (yield* read).operation;
  }

  const { operation, host } = yield* readUntil(
    store,
    read,
    ({ operation: found }, written) => {
      if (found.status === "pending") {
        return written("machine", found.machine.id);
      }

      return found.status === "building"
        ? written("snapshotOperation", id)
        : undefined;
    },
    Duration.seconds(holdSeconds)
  );

  if (host === undefined) {
    return operation;
  }

  const answered = yield* Effect.isSuccess(hosts.read(host));
  const current = yield* read;

  if (current.host === undefined || (answered && current.host === host)) {
    return current.operation;
  }

  return yield* new Action.Unavailable({
    message:
      current.host === host
        ? "the operation's host can't be reached"
        : "the operation moved to another host",
  });
});
