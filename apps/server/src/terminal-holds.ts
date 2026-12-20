import { Busy, Unconfirmed } from "@gjermundgaraba/clankerbox-sdk";
import type { actionsByName, Declared } from "@gjermundgaraba/clankerbox-sdk";
import { sessionTimeout } from "@gjermundgaraba/clankerbox-sdk/session-http";
import {
  session,
  watchTerminal,
  observeTerminal,
} from "@gjermundgaraba/clankerbox-sdk/terminal-hold";
import type { Scope } from "effect";
import {
  Deferred,
  Effect,
  Fiber,
  FiberMap,
  Option,
  Schedule,
  Semaphore,
} from "effect";

import { holdLost } from "./commands.ts";
import type { Interface as Hosts } from "./hosts.ts";
import type { MachineRow } from "./machine-chart.ts";
import { refOf } from "./steps.ts";
import type { CommandHold, Interface as Store } from "./store.ts";

type Request = typeof actionsByName.promoteTerminalHold.input.Type;

type Failure = Declared<"promoteTerminalHold">;

type Answer = Deferred.Deferred<null, Failure>;

const reconnect = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]);

const pageSize = 128;

export const terminalHolds = Effect.fnUntraced(function* (
  store: Store,
  hosts: Hosts
) {
  const watching = yield* FiberMap.make<string>();
  const start = yield* FiberMap.runtime(watching)();
  const pending = new Set<string>();
  const connections = yield* Semaphore.make(8);

  const connect = Effect.fnUntraced(function* <A, E>(
    row: MachineRow,
    ready: (
      link: Effect.Success<ReturnType<typeof session>>
    ) => Effect.Effect<A, E, Scope.Scope>
  ) {
    const { open, rotate } = yield* hosts.watch(row.host);

    const value = yield* session(open({ machine: refOf(row) })).pipe(
      Effect.flatMap(ready),
      (work) => connections.withPermit(work),
      Effect.timeout(sessionTimeout)
    );

    return { value, rotate };
  });

  const release = (hold: CommandHold) =>
    store.endCommand(hold).pipe(Effect.retry(reconnect));

  const recover = (hold: CommandHold) =>
    Effect.gen(function* () {
      const row = yield* store.commandMachine(hold);

      if (Option.isNone(row)) {
        return true;
      }

      const { value: link, rotate } = yield* connect(row.value, Effect.succeed);

      const ended = yield* Effect.raceFirst(
        Effect.as(observeTerminal(link, hold), true),
        Effect.as(rotate, false)
      );

      if (ended) {
        yield* release(hold);
      }

      return ended;
    }).pipe(
      Effect.scoped,
      Effect.retry(reconnect),
      Effect.repeat({ until: Boolean }),
      Effect.asVoid
    );

  const watch = (request: Request, answer: Answer) =>
    Effect.gen(function* () {
      const row = yield* store.reservation(request);

      const {
        value: { identity, exited },
        rotate,
      } = yield* connect(row, (link) => watchTerminal(link, request)).pipe(
        Effect.timeout(sessionTimeout),
        Effect.mapError(
          () =>
            new Unconfirmed({
              message:
                "could not verify the terminal process; the command was not dispatched",
            })
        )
      );

      const hold = { ...request, instance: row.instance, ...identity };
      yield* store.promoteHold(hold);
      pending.delete(request.holdId);
      yield* Deferred.succeed(answer, null);

      return {
        hold,
        ended: yield* Effect.raceFirst(
          Effect.isSuccess(exited),
          Effect.as(rotate, false)
        ),
      };
    }).pipe(Effect.scoped);

  const promote = (request: Request) =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<null, Failure>();
      const { holdId } = request;

      if (pending.has(holdId)) {
        return yield* new Busy({
          id: request.id,
          message: "this reservation is already being promoted",
        });
      }

      if (FiberMap.hasUnsafe(watching, holdId)) {
        return yield* holdLost(request.id);
      }

      pending.add(holdId);

      const work = watch(request, answer).pipe(
        Effect.onError((cause) => Deferred.failCause(answer, cause)),
        Effect.ensuring(Effect.sync(() => pending.delete(holdId))),
        Effect.flatMap(({ hold, ended }) =>
          ended ? release(hold) : recover(hold)
        ),
        Effect.ignore
      );

      const worker = start(holdId, work);

      return yield* Deferred.await(answer).pipe(
        Effect.onInterrupt(() =>
          Deferred.isDoneUnsafe(answer) ? Effect.void : Fiber.interrupt(worker)
        )
      );
    });

  const reconcile = Effect.gen(function* () {
    const stale = new Map(watching);

    for (const id of pending) {
      stale.delete(id);
    }

    let after = "";

    for (;;) {
      const page = yield* store.commandHolds(after, pageSize);

      for (const hold of page) {
        stale.delete(hold.holdId);

        if (!FiberMap.hasUnsafe(watching, hold.holdId)) {
          start(hold.holdId, recover(hold));
        }

        after = hold.holdId;
      }

      if (page.length < pageSize) {
        break;
      }
    }

    yield* Fiber.interruptAll(stale.values());
  });

  return { promote, reconcile };
});
