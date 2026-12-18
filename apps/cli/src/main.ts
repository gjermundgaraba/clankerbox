#!/usr/bin/env node
import { createServer } from "node:net";
import type { Socket } from "node:net";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSink from "@effect/platform-node/NodeSink";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { Invalid, sshAnswersWithin } from "@gjermundgaraba/clankerbox-sdk";
import { http } from "@gjermundgaraba/clankerbox-sdk/node";
import type { Session } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  Cause,
  Console,
  Deferred,
  Effect,
  FiberSet,
  Layer,
  Match,
  PlatformError,
  Predicate,
  Stream,
} from "effect";

import { main } from "./clankerbox.ts";
import { LocalProcess } from "./command.ts";
import { Forward } from "./forward.ts";
import { Dial } from "./ssh.ts";

// Why: NodeRuntime can exit nonzero before writes below Stdio's high water mark flush.
const write: LocalProcess["Service"]["write"] = (method, chunk) =>
  Effect.callback<undefined, PlatformError.PlatformError>((resume) => {
    const stream = process[method];

    stream.write(chunk, (cause) => {
      if (cause) {
        stream.once("error", () => undefined);
        resume(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "Stdio",
            method,
            cause,
          })
        );
      } else {
        resume(Effect.undefined);
      }
    });
  });

const bridge = (socket: Socket, link: Session, guest: number) => {
  const failed = Deferred.makeUnsafe<never, Cause.UnknownError>();

  const io = {
    evaluate: () => socket,
    onError: (error: unknown) => new Cause.UnknownError(error),
  };

  socket.on("error", (error) => {
    Deferred.doneUnsafe(failed, io.onError(error));
  });

  return Effect.gen(function* () {
    const tcp = yield* link.connect(guest);
    const input = NodeStream.fromReadable({ ...io, closeOnDone: false });

    yield* Effect.all(
      [
        Effect.andThen(Stream.runForEach(input, tcp.write), tcp.end),
        Stream.run(tcp.output, NodeSink.fromWritable(io)),
        tcp.result,
      ],
      { concurrency: "unbounded" }
    );
  }).pipe(
    Effect.raceFirst(Deferred.await(failed)),
    Effect.scoped,
    Effect.ensuring(
      Effect.sync(() => {
        socket.destroy();
      })
    ),
    Effect.catch((error) => {
      const reason = Match.value(error).pipe(
        Match.tag(
          "OperationRefused",
          ({ status }) => `guest connection refused (${status})`
        ),
        Match.tag("SessionBusy", () => "session full"),
        Match.orElse((failure) => failure.message || failure._tag)
      );

      return Console.error(`clankerbox: forward: ${reason}`);
    })
  );
};

const listen: Forward["Service"] = Effect.fnUntraced(
  function* (link, guest, local) {
    const run = yield* FiberSet.makeRuntime<never, unknown, never>();
    const host = "127.0.0.1";

    const server = createServer({ allowHalfOpen: true }, (socket) => {
      run(bridge(socket, link, guest));
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();
      })
    );
    yield* Effect.callback<undefined, Invalid>((resume) => {
      server.on("error", (error) => {
        resume(new Invalid({ message: error.message }));
      });
      server.listen(local, host, () => {
        resume(Effect.undefined);
      });
    });

    const address = server.address();

    if (address === null || Predicate.isString(address)) {
      return yield* Effect.die("expected a bound TCP listener");
    }

    return { host, port: address.port };
  }
);

NodeRuntime.runMain(
  main.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        http,
        Layer.succeed(Forward, listen),
        Layer.succeed(LocalProcess, { env: process.env, write }),
        Layer.succeed(Dial, {
          open: (host, port) =>
            NodeSocket.makeNet({ host, port, openTimeout: sshAnswersWithin }),
          firstBytesWithin: sshAnswersWithin,
        })
      )
    )
  )
);
