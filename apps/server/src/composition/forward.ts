import type { Socket } from "node:net";

import {
  bridge,
  bulkStreams,
  session,
  SessionBusy,
} from "@gjermundgaraba/clankerbox-sdk/forward";
import { Effect, Fiber, RcMap, Semaphore } from "effect";

import { Machines } from "../machines.ts";

interface Instance {
  readonly id: string;
  readonly instance: string;
}

export const makeForward = Effect.gen(function* () {
  const machines = yield* Machines;

  const sessions = yield* RcMap.make({
    lookup: ({ id, instance }: Instance) =>
      Effect.all({
        slots: Semaphore.make(bulkStreams),
        dial: Effect.forkScoped(session(machines.session(id, instance))),
      }),
  });

  const acquire = Effect.fnUntraced(function* ({ id, instance }: Instance) {
    const { dial, slots } = yield* RcMap.get(sessions, { id, instance });
    yield* Effect.acquireRelease(
      Effect.flatMap(slots.takeIfAvailable(1), (taken) =>
        taken ? Effect.void : new SessionBusy()
      ),
      () => slots.release(1)
    );

    return yield* Fiber.join(dial);
  });

  return (
    socket: Socket,
    target: Instance & { readonly guestPort: number },
    valid: () => boolean
  ) => Effect.ignore(bridge(socket, acquire(target), target.guestPort, valid));
});
