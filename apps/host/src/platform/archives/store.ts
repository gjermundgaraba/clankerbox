import { Readable } from "node:stream";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { Effect, Redacted, Stream } from "effect";

import { failure, hash } from "./transfer.ts";

export interface ArchiveConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: Redacted.Redacted;
  readonly secretAccessKey: Redacted.Redacted;
  readonly cacheBytes: number;
}

const request = <A>(
  send: (options: { abortSignal: AbortSignal }) => Promise<A>,
  fallback?: () => A
) =>
  Effect.tryPromise({
    try: async (abortSignal) => await send({ abortSignal }),
    catch: (cause) =>
      cause instanceof S3ServiceException
        ? cause.$metadata.httpStatusCode
        : undefined,
  }).pipe(
    Effect.catch((error) =>
      error === 404 && fallback !== undefined
        ? Effect.succeed(fallback())
        : Effect.fail(
            failure(
              error === undefined || error >= 500 || error === 429
                ? "interrupted"
                : "access"
            )
          )
    )
  );

const retry = <A>(call: ReturnType<typeof request<A>>) =>
  Effect.retry(call, {
    times: 1,
    while: (error) => error.reason === "interrupted",
  });

export const connect = Effect.fnUntraced(function* (config: ArchiveConfig) {
  const { bucket: Bucket, region } = config;
  const url = URL.parse(config.endpoint);

  if (
    !url ||
    url.protocol !== "https:" ||
    url.href !== `${url.origin}/` ||
    !/^[a-z0-9][a-z0-9.-]*$/u.test(Bucket)
  ) {
    return yield* failure("access");
  }

  const client = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new S3Client({
          region,
          endpoint: url.origin,
          credentials: {
            accessKeyId: Redacted.value(config.accessKeyId),
            secretAccessKey: Redacted.value(config.secretAccessKey),
          },
          maxAttempts: 1,
          forcePathStyle: true,
          followRegionRedirects: false,
          requestChecksumCalculation: "WHEN_REQUIRED",
          responseChecksumValidation: "WHEN_REQUIRED",
          requestHandler: { connectionTimeout: 10_000, socketTimeout: 60_000 },
        })
    ),
    (connection) =>
      Effect.sync(() => {
        connection.destroy();
      })
  );

  const object = (instance: string) => ({
    Bucket,
    Key: `clankerbox/${hash(instance)}`,
  });

  const length = (instance: string) =>
    retry(
      request(
        async (options) => {
          const head = await client.send(
            new HeadObjectCommand(object(instance)),
            options
          );

          return head.ContentLength ?? Number.NaN;
        },
        () => undefined
      )
    );

  const read = (instance: string) =>
    Stream.unwrap(
      retry(
        request(
          async (options) =>
            await client.send(new GetObjectCommand(object(instance)), options)
        )
      ).pipe(
        Effect.map(({ Body }) =>
          Body instanceof Readable
            ? NodeStream.fromReadable({
                evaluate: () => Body,
                onError: () => failure("interrupted"),
              })
            : Stream.fail(failure("interrupted"))
        )
      )
    );

  const initiate = Effect.fnUntraced(function* (instance: string) {
    const { UploadId } = yield* request(
      async (options) =>
        await client.send(
          new CreateMultipartUploadCommand(object(instance)),
          options
        )
    );

    return UploadId ?? (yield* failure("interrupted"));
  });

  const part = Effect.fnUntraced(function* (
    instance: string,
    UploadId: string,
    PartNumber: number,
    Body: Uint8Array
  ) {
    const { ETag } = yield* retry(
      request(
        async (options) =>
          await client.send(
            new UploadPartCommand({
              ...object(instance),
              UploadId,
              PartNumber,
              Body,
            }),
            options
          )
      )
    );

    return ETag ?? (yield* failure("interrupted"));
  });

  const complete = (
    instance: string,
    UploadId: string,
    tags: readonly string[]
  ) =>
    request(
      async (options) =>
        await client.send(
          new CompleteMultipartUploadCommand({
            ...object(instance),
            UploadId,
            MultipartUpload: {
              Parts: tags.map((ETag, index) => ({
                PartNumber: index + 1,
                ETag,
              })),
            },
          }),
          options
        )
    ).pipe(Effect.asVoid);

  const abort = (instance: string, UploadId: string) =>
    request(
      async (options) => {
        await client.send(
          new AbortMultipartUploadCommand({ ...object(instance), UploadId }),
          options
        );
      },
      () => undefined
    );

  const abandoned = Effect.fnUntraced(function* (instance: string) {
    const { Key } = object(instance);

    const { Uploads, IsTruncated } = yield* request(
      async (options) =>
        await client.send(
          new ListMultipartUploadsCommand({ Bucket, Prefix: Key }),
          options
        )
    );

    for (const upload of Uploads ?? []) {
      if (upload.Key === Key && upload.UploadId !== undefined) {
        yield* abort(instance, upload.UploadId);
      }
    }

    if (IsTruncated === true) {
      return yield* failure("interrupted");
    }
  });

  const remove = (instance: string) =>
    request(
      async (options) =>
        await client.send(new DeleteObjectCommand(object(instance)), options)
    ).pipe(Effect.asVoid);

  return {
    scope: hash(JSON.stringify([url.origin, Bucket, region])),
    length,
    read,
    initiate,
    part,
    complete,
    abort,
    abandoned,
    remove,
  };
});

export type Store = Effect.Success<ReturnType<typeof connect>>;
