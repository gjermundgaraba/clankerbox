import { duplexPair } from "node:stream";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { exec } from "@gjermundgaraba/clankerbox-sdk/node";
import type { ExecOptions } from "@gjermundgaraba/clankerbox-sdk/node";
import { session } from "@gjermundgaraba/clankerbox-sdk/testing/session";
import { Deferred, Effect } from "effect";

import type { connected } from "../src/connection.ts";
import type { GuestError } from "../src/exec.ts";
import type { Target } from "../src/runtime.ts";

const keep = (chunks: Uint8Array[]) => (chunk: Uint8Array) =>
  Effect.sync(() => {
    chunks.push(chunk);
  });

export const probe = Effect.fnUntraced(function* (
  guest: Effect.Success<ReturnType<typeof connected>>,
  {
    machine,
    ...options
  }: Pick<ExecOptions, "argv" | "timeoutSeconds" | "user"> & {
    readonly machine: Target;
  }
) {
  const [client, host] = duplexPair();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      client.destroy();
      host.destroy();
    })
  );
  const ready = yield* Deferred.make<undefined, GuestError>();

  yield* guest
    .session(
      machine,
      Effect.andThen(
        Deferred.succeed(ready, undefined),
        NodeSocket.fromDuplex(Effect.succeed(host), { disableReconnects: true })
      )
    )
    .pipe(
      Effect.onError((cause) => Deferred.failCause(ready, cause)),
      Effect.forkScoped
    );

  const link = yield* session(
    Effect.andThen(
      Deferred.await(ready),
      NodeSocket.fromDuplex(Effect.succeed(client), { disableReconnects: true })
    )
  );

  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];

  const status = yield* exec(link, {
    ...options,
    stdout: keep(stdout),
    stderr: keep(stderr),
  });

  return {
    status,
    stdout: Buffer.concat(stdout).toString(),
    stderr: Buffer.concat(stderr).toString(),
  };
}, Effect.scoped);
