import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { clankerboxErrors } from "@gjermundgaraba/clankerbox-sdk";
import { write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  stubServer,
  transport,
} from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import type {
  Endpoint,
  StubServer,
  StubServerOptions,
} from "@gjermundgaraba/clankerbox-sdk/testing/stub-server";
import { callerToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  ConfigProvider,
  Effect,
  Layer,
  Runtime,
  Redacted,
  Schema,
} from "effect";
import { CliOutput } from "effect/cli";
import type { HttpClient } from "effect/http";
import { TestConsole } from "effect/testing";

import { dispatch } from "../src/clankerbox.ts";
import { LocalProcess } from "../src/command.ts";
import { Forward } from "../src/forward.ts";

export const serverUrl = "https://cbx.test";

export const cleanup = async (stubs: StubServer[]) => {
  await Promise.all(
    stubs.splice(0).map(async (stub) => {
      await stub.dispose();
    })
  );
};

export const writeConfig = (dir: string, url = serverUrl) =>
  Effect.gen(function* () {
    const file = path.join(dir, "config.json");

    yield* write(path.join(dir, "caller.token"), Redacted.value(callerToken));
    yield* write(file, JSON.stringify({ url, token: "caller.token" }));

    return file;
  });

export interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliOptions {
  readonly write?: LocalProcess["Service"]["write"];
  readonly server?: Endpoint;
  readonly env?: Readonly<Record<string, string>>;
  readonly http?: Layer.Layer<HttpClient.HttpClient>;
}

export const cli = (
  args: readonly string[],
  options?: CliOptions
): Effect.Effect<CliRun> => {
  const network = new Map([[serverUrl, options?.server ?? "down"]]);

  const program = Effect.gen(function* () {
    const exit = yield* Effect.exit(dispatch(args));
    const stdout = yield* TestConsole.logLines;
    const stderr = yield* TestConsole.errorLines;

    let code = -1;

    Runtime.defaultTeardown(exit, (exitCode) => {
      code = exitCode;
    });

    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  });

  return program.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.fresh(TestConsole.layer),
        CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
        options?.http ?? transport(network),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { ...options?.env } })
        ),
        Layer.succeed(Forward, () =>
          Effect.die("use the CLI process for forward")
        ),
        Layer.succeed(LocalProcess, {
          env: options?.env ?? {},
          write:
            options?.write ??
            (() => Effect.die("use the CLI process for exec")),
        })
      )
    )
  );
};

export const serverIn =
  (stubs: StubServer[]) => (options?: StubServerOptions) => {
    const stub = stubServer(options);

    stubs.push(stub);

    return stub;
  };

const ErrorDocument = Schema.Union(
  clankerboxErrors.map(({ fields: { _tag, ...fields } }) =>
    Schema.Struct({ ...fields, tag: _tag, retryable: Schema.Boolean })
  )
);

const JsonError = Schema.fromJsonString(
  Schema.Struct({ error: ErrorDocument })
);

export const decodeJson = <S extends Schema.Top>(schema: S, text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text, {
    onExcessProperty: "ignore",
  });

const decodeError = Schema.decodeUnknownSync(JsonError);

export const decodeJsonError = (text: string) =>
  decodeError(text, { onExcessProperty: "error" });

export const sizes = ["--cpu", "3", "--memory-mib", "6144", "--disk-gib", "90"];

export const create = ["create", "--snapshot", "web", ...sizes];
