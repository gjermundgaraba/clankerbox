import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { createServer as createTls } from "node:tls";

import { BindFailed } from "@gjermundgaraba/clankerbox-sdk";
import { abort } from "@gjermundgaraba/clankerbox-sdk/forward";
import { Effect, FiberSet, Predicate } from "effect";

import type { Listeners } from "../endpoints.ts";
import type { Publishing } from "../settings.ts";
import { CannotStart } from "../store.ts";
import type { Publication } from "../store.ts";
import { makeForward } from "./forward.ts";

interface Route {
  readonly row: Publication;
  readonly clients: Set<Socket>;
  readonly close: (() => void) | undefined;
}

const listen = (server: Server, address: string, port: number) =>
  Effect.callback<number, BindFailed>((resume) => {
    const fail = (cause: Error) => {
      resume(
        new BindFailed({
          port,
          message: `cannot listen on ${address}:${port}: ${cause.message}`,
        })
      );
    };

    server.once("error", fail);
    server.listen(port, address, () => {
      server.off("error", fail);
      server.on("error", () => undefined);
      const bound = server.address();

      if (bound === null || Predicate.isString(bound)) {
        resume(Effect.die("expected a TCP listener"));
      } else {
        resume(Effect.succeed(bound.port));
      }
    });

    return Effect.sync(() => {
      server.close();
    });
  });

const track = (sockets: Set<Socket>, socket: Socket) => {
  sockets.add(socket);
  socket.once("close", () => {
    sockets.delete(socket);
  });
};

export const listeners = Effect.fnUntraced(function* ({ http }: Publishing) {
  const forward = yield* makeForward;
  const run = yield* FiberSet.makeRuntime<never, unknown, never>();
  const routes = new Map<string, Route>();

  const withdraw = (endpointId: string) => {
    const route = routes.get(endpointId);

    if (route) {
      routes.delete(endpointId);
      route.close?.();

      for (const socket of route.clients) {
        abort(socket);
      }
    }
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const id of routes.keys()) {
        withdraw(id);
      }
    })
  );

  const accept = (
    socket: Socket,
    endpointId: string,
    mode: Publication["mode"]
  ) => {
    socket.on("error", () => undefined);
    const route = routes.get(endpointId);

    if (!route || route.row.mode !== mode) {
      abort(socket);

      return;
    }

    track(route.clients, socket);
    run(forward(socket, route.row, () => routes.get(endpointId) === route));
  };

  const bind: Listeners["bind"] = Effect.fnUntraced(
    function* (address, port, endpointId) {
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        accept(socket, endpointId, "tcp");
      });

      const assigned = yield* listen(server, address, port);

      return {
        port: assigned,
        close: () => {
          server.close();
        },
      };
    }
  );

  let httpPort: number | undefined;

  if (http) {
    const suffix = `.${http.domain.toLowerCase()}`;

    const server = yield* Effect.try({
      try: () =>
        createTls(
          {
            cert: http.cert,
            key: http.key,
            ALPNProtocols: ["http/1.1"],
            allowHalfOpen: true,
          },
          (socket) => {
            const name = Predicate.isString(socket.servername)
              ? socket.servername.toLowerCase()
              : "";

            if (name.endsWith(suffix)) {
              accept(socket, name.slice(0, -suffix.length), "http");
            } else {
              socket.destroy();
            }
          }
        ),
      catch: () =>
        new CannotStart({
          message:
            "cannot load the certificate and key for published HTTPS services",
        }),
    });

    const connections = new Set<Socket>();
    server.on("connection", (socket) => {
      track(connections, socket);
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();

        for (const socket of connections) {
          socket.destroy();
        }
      })
    );
    httpPort = yield* listen(server, http.address, http.port).pipe(
      Effect.mapError(({ message }) => new CannotStart({ message }))
    );
  }

  return {
    httpPort,
    bind,
    withdraw,
    activate: (row, binding) => {
      routes.set(row.endpointId, {
        row,
        clients: new Set(),
        close: binding?.close,
      });
    },
  } satisfies Listeners;
});
