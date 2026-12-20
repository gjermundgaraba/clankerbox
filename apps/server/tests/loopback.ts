import { once } from "node:events";
import { createServer } from "node:net";
import type { Socket } from "node:net";

import { Effect, Predicate, Queue } from "effect";

export const loopback = Effect.gen(function* () {
  const peers: Socket[] = [];
  const accepted = yield* Queue.unbounded<Socket>();

  const server = createServer({ allowHalfOpen: true }, (peer) => {
    peers.push(peer);
    Queue.offerUnsafe(accepted, peer);
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.close();

      for (const peer of peers) {
        peer.destroy();
      }
    })
  );

  const port = yield* Effect.promise(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();

    if (address === null || Predicate.isString(address)) {
      throw new Error("expected a TCP listener");
    }

    return address.port;
  });

  return { server, port, accept: Queue.take(accepted) };
});
