import { Capacity } from "@gjermundgaraba/clankerbox-sdk";
import type { SshEndpoint, Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Context, Effect, Exit, Layer, Option, Scope, Semaphore } from "effect";

import { Runtime } from "./runtime.ts";
import type {
  Booting,
  Dial,
  Identity,
  MachineRef,
  Reach,
  Target,
} from "./runtime.ts";
import type { PortRange } from "./settings.ts";

export type Relay = (dial: Dial) => Effect.Effect<void>;

export interface RelaysInterface {
  readonly bind: (
    address: string,
    port: number
  ) => Effect.Effect<Option.Option<Relay>, Internal, Scope.Scope>;
}

export class Relays extends Context.Service<Relays, RelaysInterface>()(
  "@clankerbox/host/Relays"
) {}

export interface Reopened {
  readonly machine: Target;
  readonly port: number;
}

export interface Claim {
  readonly port: number;
  readonly release: Effect.Effect<void>;
}

export interface Interface {
  readonly available: (
    taken: ReadonlySet<number>
  ) => Effect.Effect<void, Capacity | Internal>;
  readonly claim: (
    machine: Identity,
    taken: ReadonlySet<number>
  ) => Effect.Effect<Claim, Capacity | Internal>;
  readonly endpoint: (port: number) => SshEndpoint;
  readonly checkPort: (
    action: Booting,
    machine: MachineRef
  ) => Effect.Effect<void, Capacity | Internal>;
  readonly open: (
    machine: Target,
    port: number,
    taken: ReadonlySet<number>
  ) => Effect.Effect<Option.Option<number>, Capacity | Internal>;
  readonly close: (machine: Identity) => Effect.Effect<void>;
  readonly adopt: (
    machines: readonly Reopened[]
  ) => Effect.Effect<ReadonlyMap<string, number>>;
}

export class Reaches extends Context.Service<Reaches, Interface>()(
  "@clankerbox/host/Reaches"
) {}

interface Hold {
  readonly instance: string;
  readonly port: number;
  readonly relay: Relay;
  readonly scope: Scope.Closeable;
  relaying: boolean;
}

export const make = (
  reach: Reach,
  address: string,
  ports: PortRange
): Effect.Effect<Interface, never, Relays | Scope.Scope> =>
  Effect.gen(function* () {
    const relays = yield* Relays;
    const scope = yield* Effect.scope;

    const noneFree = new Capacity({
      message: `no free port in ${ports.first}-${ports.last} on ${address}`,
    });

    const endpoint = (port: number): SshEndpoint => ({ host: address, port });

    const firstFree = (taken: ReadonlySet<number>) =>
      Effect.gen(function* () {
        for (let port = ports.first; port <= ports.last; port += 1) {
          if (!taken.has(port)) {
            const bound = yield* relays.bind(address, port);

            if (Option.isSome(bound)) {
              return { port, relay: bound.value };
            }
          }
        }

        return yield* noneFree;
      });

    const available = (taken: ReadonlySet<number>) =>
      Effect.asVoid(Effect.scoped(firstFree(taken)));

    if (reach._tag === "published") {
      return {
        available,
        claim: (_machine, taken) =>
          Effect.map(Effect.scoped(firstFree(taken)), ({ port }) => ({
            port,
            release: Effect.void,
          })),
        endpoint,
        checkPort: (action, { name, port }) =>
          port === undefined
            ? Effect.void
            : Effect.flatMap(
                Effect.scoped(relays.bind(address, port)),
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new Capacity({
                        message: `${action} ${name} needs port ${port} on ${address}, which another program on this host holds: free it, then ask again`,
                      })
                    ),
                  onSome: () => Effect.void,
                })
              ),
        open: (_machine, port) => Effect.succeedSome(port),
        close: () => Effect.void,
        adopt: (machines) =>
          Effect.succeed(
            new Map(machines.map(({ machine, port }) => [machine.name, port]))
          ),
      };
    }

    const holds = new Map<string, Hold>();
    const holding = yield* Semaphore.make(1);

    const stored = (machine: Identity, hold: Hold) =>
      Effect.andThen(
        Effect.suspend(() => {
          const before = holds.get(machine.name);

          return before === undefined
            ? Effect.void
            : Scope.close(before.scope, Exit.void);
        }),
        Effect.sync(() => {
          holds.set(machine.name, hold);
        })
      );

    const released = (machine: Identity, hold: Hold) =>
      Effect.andThen(
        Effect.sync(() => {
          if (holds.get(machine.name) === hold) {
            holds.delete(machine.name);
          }
        }),
        Scope.close(hold.scope, Exit.void)
      );

    const kept = (
      machine: Identity,
      bound: Effect.Effect<
        { readonly port: number; readonly relay: Relay },
        Capacity | Internal,
        Scope.Scope
      >
    ) =>
      Effect.flatMap(Scope.fork(scope), (own) =>
        bound.pipe(
          Scope.provide(own),
          Effect.map(({ port, relay }): Hold => ({
            instance: machine.instance,
            port,
            relay,
            scope: own,
            relaying: false,
          })),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? stored(machine, exit.value)
              : Scope.close(own, exit)
          )
        )
      );

    const relayed = (machine: Target, hold: Hold) =>
      hold.relaying
        ? Effect.void
        : Effect.andThen(
            hold.relay(reach.dial(machine)),
            Effect.sync(() => {
              hold.relaying = true;
            })
          );

    const open: Interface["open"] = (machine, port, taken) =>
      Effect.gen(function* () {
        const before = holds.get(machine.name);

        if (before !== undefined) {
          if (before.instance !== machine.instance) {
            return Option.none<number>();
          }

          yield* relayed(machine, before);

          return Option.some(before.port);
        }

        const hold = yield* kept(
          machine,
          Effect.flatMap(
            relays.bind(address, port),
            Option.match({
              onSome: (relay) => Effect.succeed({ port, relay }),
              onNone: () =>
                Effect.tap(firstFree(taken), (free) =>
                  Effect.logInfo(
                    `${machine.name}: another program holds port ${port}, so it is reached at ${free.port}`
                  )
                ),
            })
          )
        );

        yield* relayed(machine, hold);

        return Option.some(hold.port);
      }).pipe(holding.withPermits(1));

    return {
      available,
      claim: (machine, taken) =>
        holding.withPermits(1)(
          Effect.map(kept(machine, firstFree(taken)), (hold) => ({
            port: hold.port,
            release: holding.withPermits(1)(released(machine, hold)),
          }))
        ),
      endpoint,
      checkPort: () => Effect.void,
      open,
      close: (machine) =>
        holding.withPermits(1)(
          Effect.suspend(() => {
            const hold = holds.get(machine.name);

            return hold === undefined || hold.instance !== machine.instance
              ? Effect.void
              : released(machine, hold);
          })
        ),
      adopt: (machines) => {
        const given = new Set(machines.map(({ port }) => port));

        return Effect.map(
          Effect.forEach(machines, ({ machine, port }) =>
            open(machine, port, given).pipe(
              Effect.map((at) =>
                Option.match(at, {
                  onNone: () => [],
                  onSome: (reached) => [[machine.name, reached] as const],
                })
              ),
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning(
                    `adopt: no relay for ${machine.name}: ${error.message}`
                  ),
                  []
                )
              )
            )
          ),
          (reached) => new Map(reached.flat())
        );
      },
    };
  });

export const layer = (
  address: string,
  ports: PortRange
): Layer.Layer<Reaches, never, Runtime | Relays> =>
  Layer.effect(
    Reaches,
    Effect.flatMap(Runtime, ({ reach }) => make(reach, address, ports))
  );
