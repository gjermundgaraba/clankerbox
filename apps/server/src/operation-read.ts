import { NotFound } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Effect, Option } from "effect";

import { hold } from "./driver.ts";
import type { Interface as Hosts } from "./hosts.ts";
import type { Interface as Store, Progress } from "./store.ts";

export const readOperation = Effect.fn("getOperation")(function* (
  store: Store,
  hosts: Hosts,
  id: string,
  holdSeconds: number | undefined
) {
  const command = store.findCommand(id);
  const first = Option.getOrUndefined(yield* command)?.operation;

  if (
    first !== undefined &&
    (holdSeconds === undefined || first.status !== "pending")
  ) {
    return first;
  }

  const read = Effect.flatMap(
    first === undefined ? store.findSnapshotOperation(id) : command,
    (found: Option.Option<Progress>) =>
      Effect.fromOption(
        found,
        () => new NotFound({ id, message: `no operation ${id}` })
      )
  );

  const { operation, host } = yield* hold(
    store,
    first === undefined ? "snapshotOperation" : "machine",
    first?.machine.id ?? id,
    read,
    ({ operation: { status } }) =>
      status !== "pending" && status !== "building",
    holdSeconds
  );

  if (holdSeconds === undefined || host === undefined) {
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
