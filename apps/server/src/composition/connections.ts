import { changes, waits } from "@clankerbox/serving";
import type { Join } from "@clankerbox/serving";
import { Effect, Semaphore } from "effect";

import type { Interface as Authority } from "../authority.ts";
import * as Hosts from "../hosts.ts";
import type { Link } from "../hosts.ts";

interface Slot {
  readonly valid: () => boolean;
  value?: Link | Hosts.Incompatible;
}

export const connections = (authority: Authority) => {
  const links = new Map<string, Slot>();

  const current = (id: string) => {
    const slot = links.get(id);

    return slot?.valid() === true ? slot : undefined;
  };

  const join: Join = Effect.fnUntraced(function* (id, token, mismatch) {
    const grant = yield* authority.authenticate(id, token);

    if (grant === undefined || !grant.valid()) {
      return 401 as const;
    }

    const incumbent = current(id);

    if (incumbent && !(incumbent.value instanceof Hosts.Incompatible)) {
      return 409 as const;
    }

    const slot: Slot = { valid: grant.valid };
    links.set(id, slot);

    if (mismatch !== undefined) {
      slot.value = new Hosts.Incompatible({ host: id, message: mismatch });

      return 400 as const;
    }

    const valid = () =>
      current(id) === slot && !(slot.value instanceof Hosts.Incompatible);

    const close = () => {
      if (
        links.get(id) === slot &&
        !(slot.value instanceof Hosts.Incompatible)
      ) {
        links.delete(id);
      }
    };

    yield* Effect.addFinalizer(() => Effect.sync(close));

    return {
      valid,
      revoked: grant.revoked,
      close,
      ready: (client) =>
        Effect.gen(function* () {
          const link = {
            client,
            valid,
            wait: yield* Semaphore.make(waits),
            change: yield* Semaphore.make(changes),
          };

          const info = yield* Effect.result(Hosts.probe(id, link));

          if (!valid()) {
            return yield* Effect.fail("unavailable" as const);
          }

          if (info._tag === "Failure") {
            if (info.failure instanceof Hosts.Incompatible) {
              slot.value = info.failure;
            }

            return yield* Effect.fail("unavailable" as const);
          }

          slot.value = link;
        }),
    };
  });

  return {
    join,
    hosts: Hosts.make(authority.fleet, (id) => current(id)?.value),
  };
};
