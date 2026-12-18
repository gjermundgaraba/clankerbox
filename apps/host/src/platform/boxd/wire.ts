import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Client, credentials, Metadata, status } from "@grpc/grpc-js";
import type { ChannelCredentials } from "@grpc/grpc-js";
import { Effect, FileSystem, Redacted, Schema } from "effect";

import { CannotStart } from "../../runtime.ts";
import type { Chunk, Open } from "./exec.ts";
import { method } from "./protocol.ts";
import type { Unary } from "./protocol.ts";

const keyPattern = /^bxd_[A-Za-z0-9]{43}$/u;

export const authorize = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  const invalid = () =>
    new CannotStart({
      message: `Expected an owner-only file with a Boxd member API key at ${file}`,
    });

  const info = yield* fs.stat(file).pipe(Effect.mapError(invalid));

  if (info.type !== "File" || (info.mode & 0o077) !== 0) {
    return yield* invalid();
  }

  const key = yield* fs.readFileString(file).pipe(
    Effect.map((text) => Redacted.make(text.trim())),
    Effect.mapError(invalid)
  );

  if (!keyPattern.test(Redacted.value(key))) {
    return yield* invalid();
  }

  const bearer = credentials.createFromMetadataGenerator((_, send) => {
    const metadata = new Metadata();
    metadata.set("authorization", `Bearer ${Redacted.value(key)}`);
    send(null, metadata);
  });

  return credentials.combineChannelCredentials(credentials.createSsl(), bearer);
});

export const connect = (
  address: string,
  auth: ChannelCredentials,
  purpose?: "inventory"
) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new Client(address, auth, {
          "grpc.enable_retries": 0,
          "grpc.enable_http_proxy": 0,
          "grpc.max_send_message_length": 4 * 1024 * 1024,
          "grpc.max_receive_message_length":
            (purpose === "inventory" ? 64 : 4) * 1024 * 1024,
        })
    ),
    (client) =>
      Effect.sync(() => {
        client.close();
      })
  );

export const unary =
  (client: Client) =>
  <A>(
    name: Unary,
    request: Readonly<Record<string, Schema.Json>>,
    response: Schema.Decoder<A>
  ) => {
    const { path, requestSerialize, responseDeserialize } = method(name);

    return Effect.callback<object | undefined, Internal>((resume) => {
      const call = client.makeUnaryRequest(
        path,
        requestSerialize,
        responseDeserialize,
        request,
        { deadline: Date.now() + 60_000 },
        (error, value) => {
          if (error === null && value !== undefined) {
            resume(Effect.succeed(value));
          } else if (name === "GetVm" && error?.code === status.NOT_FOUND) {
            resume(Effect.undefined);
          } else {
            resume(
              Effect.fail(
                new Internal({
                  message: `Boxd ${name}: gRPC ${error?.code ?? "missing response"}`,
                })
              )
            );
          }
        }
      );

      return Effect.sync(() => {
        call.cancel();
      });
    }).pipe(
      Effect.flatMap((value) =>
        Schema.decodeEffect(response)(value).pipe(
          Effect.mapError(
            () => new Internal({ message: `Boxd ${name}: invalid response` })
          )
        )
      )
    );
  };

export const open = (client: Client): Open => {
  const { path, requestSerialize, responseDeserialize } = method("Exec");

  return () =>
    client.makeBidiStreamRequest<Chunk, Chunk>(
      path,
      requestSerialize,
      responseDeserialize
    );
};
