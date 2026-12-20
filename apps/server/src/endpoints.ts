import {
  PortsExhausted,
  PublishingDisabled,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  actionsByName,
  BindFailed,
  Declared,
  ListedEndpoint,
} from "@gjermundgaraba/clankerbox-sdk";
import { Context, Effect, Layer, Option, Semaphore } from "effect";
import type { Scope } from "effect";

import { madeMachine } from "./machines.ts";
import type { Machines } from "./machines.ts";
import type { Publishing } from "./settings.ts";
import { CannotStart, Store } from "./store.ts";
import type { Publication } from "./store.ts";

type Action<
  N extends "publishEndpoint" | "listEndpoints" | "unpublishEndpoint",
> = (
  request: (typeof actionsByName)[N]["input"]["Type"]
) => Effect.Effect<(typeof actionsByName)[N]["success"]["Type"], Declared<N>>;

interface Bound {
  readonly port: number;
  readonly close: () => void;
}

export interface Listeners {
  readonly httpPort: number | undefined;
  readonly bind: (
    address: string,
    port: number,
    endpointId: string
  ) => Effect.Effect<Bound, BindFailed>;
  readonly activate: (row: Publication, binding?: Bound) => void;
  readonly withdraw: (endpointId: string) => void;
}

export class Endpoints extends Context.Service<
  Endpoints,
  {
    readonly httpPort: number | undefined;
    readonly publish: Action<"publishEndpoint">;
    readonly list: Action<"listEndpoints">;
    readonly unpublish: Action<"unpublishEndpoint">;
  }
>()("@clankerbox/server/Endpoints") {}

const show = (
  { tcp, http }: Publishing,
  { instance: _instance, ...row }: Publication
): ListedEndpoint => {
  if (row.mode === "tcp") {
    return tcp ? { ...row, host: tcp.host } : { ...row, disabled: true };
  }

  return http
    ? { ...row, url: `https://${row.endpointId}.${http.domain}/` }
    : { ...row, disabled: true };
};

const disabled = (mode: Publication["mode"]) =>
  new PublishingDisabled({
    mode,
    message: `${mode} publication is disabled on this control plane`,
  });

const nextPort = (tcp: NonNullable<Publishing["tcp"]>, last: number) => {
  const port = tcp.firstPort === 0 ? 0 : Math.max(tcp.firstPort, last + 1);

  return port <= tcp.lastPort
    ? Effect.succeed(port)
    : new PortsExhausted({
        message: `no unused TCP port remains in ${tcp.firstPort}–${tcp.lastPort}; extend the range`,
      });
};

const make = Effect.fnUntraced(function* (
  config: Publishing,
  listen: Effect.Effect<Listeners, CannotStart, Scope.Scope | Machines>
) {
  const store = yield* Store;
  const listeners = yield* listen;
  const { tcp, http } = config;
  yield* store.onWithdrawal(listeners.withdraw);

  for (const row of yield* store.publications()) {
    if (row.mode === "tcp" && tcp) {
      if (
        tcp.firstPort !== 0 &&
        (row.port < tcp.firstPort || row.port > tcp.lastPort)
      ) {
        return yield* new CannotStart({
          message: `published port ${row.port} is outside the configured TCP range`,
        });
      }

      yield* listeners.bind(tcp.address, row.port, row.endpointId).pipe(
        Effect.tap((binding) =>
          Effect.sync(() => {
            listeners.activate(row, binding);
          })
        ),
        Effect.mapError(({ message }) => new CannotStart({ message })),
        Effect.uninterruptible
      );
    } else if (row.mode === "http" && http) {
      listeners.activate(row);
    }
  }

  const reserve = Effect.fnUntraced(function* (
    target: Pick<Publication, "id" | "instance" | "guestPort" | "mode">
  ) {
    const endpointId = globalThis.crypto.randomUUID();
    const { mode } = target;

    if (mode === "tcp" && tcp) {
      const port = yield* nextPort(tcp, yield* store.lastPublishedPort);
      const binding = yield* listeners.bind(tcp.address, port, endpointId);

      return {
        row: { ...target, mode, endpointId, port: binding.port } as const,
        binding,
      };
    }

    if (mode === "http" && http) {
      return {
        row: { ...target, mode, endpointId } as const,
        binding: undefined,
      };
    }

    return yield* disabled(mode);
  });

  const create = Effect.fnUntraced(function* (
    target: Parameters<typeof reserve>[0]
  ) {
    const { row, binding } = yield* reserve(target);
    yield* store
      .insertPublication(row, () => {
        listeners.activate(row, binding);
      })
      .pipe(Effect.onError(() => Effect.sync(() => binding?.close())));

    return row;
  });

  const changes = yield* Semaphore.make(1);

  const publish: Action<"publishEndpoint"> = Effect.fn("Endpoints.publish")(
    function* (request) {
      const { instance } = yield* madeMachine(store, request.id);
      const target = { ...request, instance };
      const existing = yield* store.publication(target);

      const row = Option.isSome(existing)
        ? existing.value
        : yield* create(target);

      const endpoint = show(config, row);

      return "disabled" in endpoint ? yield* disabled(row.mode) : endpoint;
    },
    Effect.uninterruptible,
    (work) => changes.withPermit(work)
  );

  return Endpoints.of({
    httpPort: listeners.httpPort,
    publish,
    list: ({ id }) =>
      Effect.map(store.publications(id), (rows) =>
        rows.map((row) => show(config, row))
      ),
    unpublish: ({ endpointId }) =>
      changes.withPermit(store.removePublication(endpointId.toLowerCase())),
  });
});

export const layer = (
  config: Publishing,
  listen: Effect.Effect<Listeners, CannotStart, Scope.Scope | Machines>
) => Layer.effect(Endpoints, make(config, listen));
