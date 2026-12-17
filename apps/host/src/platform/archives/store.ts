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
import { Data, Effect, Redacted, Stream } from "effect";

import { failure, hash } from "./transfer.ts";

export interface ArchiveConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: Redacted.Redacted;
  readonly secretAccessKey: Redacted.Redacted;
  readonly cacheBytes: number;
}

export class CompletionRefused extends Data.TaggedError("CompletionRefused") {}

const send = <A>(call: (options: { abortSignal: AbortSignal }) => Promise<A>) =>
  Effect.tryPromise({
    try: async (abortSignal) => await call({ abortSignal }),
    catch: (cause) => (cause instanceof S3ServiceException ? cause : undefined),
  });

const storageFailure = (status: number | undefined) =>
  failure(
    status === undefined || status >= 500 || status === 429
      ? "interrupted"
      : "access"
  );

const request = <A>(
  call: (options: { abortSignal: AbortSignal }) => Promise<A>,
  fallback?: () => A
) =>
  send(call).pipe(
    Effect.catch((error) => {
      const status = error?.$metadata.httpStatusCode;

      return status === 404 && fallback !== undefined
        ? Effect.succeed(fallback())
        : Effect.fail(storageFailure(status));
    })
  );

// https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html
const completionFailure = (error: S3ServiceException | undefined) => {
  const status = error?.$metadata.httpStatusCode;

  if (
    error !== undefined &&
    ((status === 400 &&
      ["EntityTooSmall", "InvalidPart", "InvalidPartOrder"].includes(
        error.name
      )) ||
      (status === 403 && error.name === "AccessDenied"))
  ) {
    return new CompletionRefused();
  }

  return storageFailure(status);
};

const retry = <A>(call: ReturnType<typeof request<A>>) =>
  Effect.retry(call, {
    times: 1,
    while: (error) => error.reason === "interrupted",
  });

export const httpsOrigin = (endpoint: string) => {
  const url = URL.parse(endpoint);

  return url?.protocol === "https:" && url.href === `${url.origin}/`
    ? url.origin
    : undefined;
};

export const connect = Effect.fnUntraced(function* (config: ArchiveConfig) {
  const { bucket: Bucket, region } = config;
  const endpoint = httpsOrigin(config.endpoint);

  if (endpoint === undefined || !/^[a-z0-9][a-z0-9.-]*$/u.test(Bucket)) {
    return yield* failure("access");
  }

  const client = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new S3Client({
          region,
          endpoint,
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
    send(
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
    ).pipe(Effect.mapError(completionFailure), Effect.asVoid);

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
    scope: hash(JSON.stringify([endpoint, Bucket, region])),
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
