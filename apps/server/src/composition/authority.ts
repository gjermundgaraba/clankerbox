import { callerInConstantTime } from "@clankerbox/serving/callers";
import { Internal, Invalid, secretKind } from "@gjermundgaraba/clankerbox-sdk";
import { elapsedSinceNow } from "@gjermundgaraba/clankerbox-sdk/node";
import { Clock, Deferred, Effect, Layer, Redacted } from "effect";

import { Authority } from "../authority.ts";
import type { Fleet, Grant, Interface } from "../authority.ts";
import type { Member } from "../hosts.ts";
import { Store } from "../store.ts";
import { readBindings } from "./membership.ts";
import type { Binding } from "./membership.ts";

const lifetime = 3000;

interface Approval extends Grant {
  readonly revoke: () => void;
}

export const make = Effect.fnUntraced(function* (
  dir: string,
  read: ReturnType<typeof readBindings> = readBindings(dir)
) {
  const store = yield* Store;
  const clock = yield* Clock.Clock;
  const owners = yield* store.referencedHosts;
  const grants = new Map<string, Approval>();
  let known = new Map<string, Binding>();

  let snapshot:
    | { readonly fleet: Fleet; readonly age: () => number }
    | undefined;

  const invalidate = () => {
    snapshot = undefined;

    for (const grant of grants.values()) {
      grant.revoke();
    }

    grants.clear();
  };

  const current = () => {
    if (snapshot !== undefined && snapshot.age() >= lifetime) {
      invalidate();
    }

    return snapshot;
  };

  const approval = (): Approval => {
    const ended = Deferred.makeUnsafe<undefined>();

    return {
      valid: () => current() !== undefined && !Deferred.isDoneUnsafe(ended),
      revoked: Deferred.await(ended),
      revoke: () => {
        Deferred.doneUnsafe(ended, Effect.undefined);
      },
    };
  };

  const invalid = (reason: string) =>
    new Invalid({ file: `${dir}/hosts`, message: `${dir}/hosts: ${reason}` });

  const active = (id: string) => known.get(id)?.status === "active";

  const refresh = Effect.gen(function* () {
    const age = elapsedSinceNow(clock);
    const next = yield* read;

    for (const [id, { verifier }] of known) {
      if (next.get(id)?.verifier !== verifier) {
        return yield* invalid(`cannot remove or replace ${id}; use revoke`);
      }
    }

    const members: Member[] = [];
    const revoked: string[] = [];

    if (age() >= lifetime) {
      return yield* invalid("authorization read expired");
    }

    current();

    for (const [id, binding] of next) {
      const previous = grants.get(id);
      const denied = binding.status === "revoked";

      if (
        previous !== undefined &&
        (denied || known.get(id)?.generation !== binding.generation)
      ) {
        previous.revoke();
        grants.delete(id);
      }

      if (denied) {
        revoked.push(id);
        continue;
      }

      const grant = grants.get(id) ?? approval();
      grants.set(id, grant);
      members.push({
        id,
        draining: binding.status === "draining",
        eligible: (source) =>
          grant.valid() && (source === "copy" || active(id)),
      });
    }

    known = next;
    snapshot = { age, fleet: { members, revoked } };
  });

  yield* refresh;

  for (const id of owners) {
    if (!known.has(id)) {
      return yield* new Invalid({
        file: `${dir}/hosts`,
        message: `Missing binding for stored host ${id}; restore the matching host file`,
      });
    }
  }

  yield* Effect.addFinalizer(() => Effect.sync(invalidate));
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        yield* Effect.sleep(1000);
        yield* refresh.pipe(
          Effect.catch((error) => {
            const report = snapshot !== undefined;
            invalidate();

            return report ? Effect.logError(error.message) : Effect.void;
          })
        );
      })
    )
  );
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.suspend(() => {
        const live = current();

        return Effect.sleep(
          live === undefined ? lifetime : Math.max(1, lifetime - live.age())
        );
      })
    )
  );

  return {
    fleet: Effect.suspend(() => {
      const live = current();

      return live === undefined
        ? Effect.fail(
            new Internal({ message: "Host authorization is unavailable" })
          )
        : Effect.succeed(live.fleet);
    }),
    authenticate: (id, token) =>
      Effect.sync(() => {
        const value = Redacted.value(token);

        if (secretKind(value) !== "host" || current() === undefined) {
          return undefined;
        }

        const binding = known.get(id);
        const grant = grants.get(id);

        if (binding === undefined || grant === undefined) {
          return undefined;
        }

        const caller = { name: id, hash: Buffer.from(binding.verifier, "hex") };

        return callerInConstantTime([caller], value) === undefined
          ? undefined
          : grant;
      }),
  } satisfies Interface;
});

export const layer = (stateDir: string) =>
  Layer.effect(Authority, make(stateDir));
