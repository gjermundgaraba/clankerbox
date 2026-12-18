import { once } from "node:events";
import { createServer as createTcpServer } from "node:net";
import path from "node:path";
import { connect as connectTls } from "node:tls";

import type { Listener } from "@clankerbox/serving";
import { hashToken } from "@clankerbox/serving/callers";
import type { Caller } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  read as readFile,
  scratch,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { testTls, hostToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
  Predicate,
  Schedule,
  Scope,
} from "effect";
import { HttpClient, HttpServer } from "effect/http";
import { expect } from "vite-plus/test";

import { hostLayer } from "../src/composition/host.ts";
import { connected, provisioner } from "../src/connection.ts";
import { Operations } from "../src/operations.ts";
import type { Interface as OperationsInterface } from "../src/operations.ts";
import { Runtime } from "../src/runtime.ts";
import type {
  Admission,
  Interface as RuntimeInterface,
  Target,
} from "../src/runtime.ts";
import type { HostSettings } from "../src/settings.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type {
  FakeOptions,
  FakeRuntime,
  FakeRuntimeName,
} from "./fake-runtime.ts";

export { presets } from "./fake-runtime.ts";

export type { FakeRuntimeName } from "./fake-runtime.ts";

export const image = "registry.example/ubuntu@sha256:00";

export const hostConfig = (
  stateDir: string,
  id = "smolvm",
  bases: ReadonlyMap<string, string> = new Map([["ubuntu", image]])
): HostSettings => ({ id, stateDir, bases });

export const loopbackServer = (
  port = 0,
  callers: readonly Caller[] = [
    { name: "cp", hash: hashToken(Redacted.value(hostToken)) },
  ]
) => ({ address: "127.0.0.1", port, tls: testTls, callers });

export interface HostOptions {
  readonly id?: string;
  readonly port?: number;
  readonly bases?: ReadonlyMap<string, string>;
  readonly logger?: Logger.Logger<unknown, unknown>;
  readonly http?: Layer.Layer<HttpClient.HttpClient>;
  readonly callers?: readonly Caller[];
  readonly listen?: Listener;
}

export interface ServedHost {
  readonly id: string;
  readonly dir: string;
  readonly stateDir: string;
  readonly url: string;
  readonly operations: OperationsInterface;
  readonly dispose: Effect.Effect<void>;
}

export interface TestHost extends ServedHost {
  readonly fake: FakeRuntime;
}

export const noHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() =>
    Effect.die("a test host made an HTTP request it was given no client for")
  )
);

export const startHostOver = <E>(
  dir: string,
  runtime: Layer.Layer<
    Runtime,
    E,
    NodeServices.NodeServices | HttpClient.HttpClient
  >,
  options?: HostOptions
) =>
  Effect.gen(function* () {
    const id = options?.id ?? "smolvm";
    const stateDir = path.join(dir, "state");
    const scope = yield* Scope.make();

    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));

    const settings = hostConfig(stateDir, id, options?.bases);

    const context = yield* Layer.buildWithScope(
      hostLayer(
        settings,
        runtime,
        options?.listen ?? loopbackServer(options?.port, options?.callers)
      ).pipe(
        Layer.provide(options?.http ?? noHttp),
        Layer.provideMerge(
          Logger.layer(options?.logger === undefined ? [] : [options.logger])
        ),
        Layer.provide(NodeServices.layer)
      ),
      scope
    );

    const host: ServedHost = {
      id,
      dir,
      stateDir,
      url:
        options?.listen && "socket" in options.listen
          ? options.listen.socket
          : HttpServer.formatAddress(
              Context.get(context, HttpServer.HttpServer).address
            ).replace("http:", "https:"),
      operations: Context.get(context, Operations),
      dispose: Scope.close(scope, Exit.void),
    };

    return host;
  });

export const startHost = (
  dir: string,
  options?: HostOptions & {
    readonly fake?: FakeRuntime;
    readonly as?: FakeRuntimeName;
    readonly runtime?: Omit<FakeOptions, "dir" | "as">;
  }
) => {
  const fake =
    options?.fake ??
    fakeRuntime({
      dir,
      as: options?.as,
      ...options?.runtime,
    });

  return Effect.map(
    startHostOver(dir, fake.layer, {
      ...options,
      id: options?.id ?? options?.as ?? "smolvm",
    }),
    (host): TestHost => ({ ...host, fake })
  );
};

export const testHost = Effect.fnUntraced(function* (
  options?: Parameters<typeof startHost>[1] & { readonly dir?: string }
) {
  return yield* startHost(options?.dir ?? (yield* scratch), options);
});

export const admitOn = (runtime: RuntimeInterface): Admission["admit"] =>
  runtime.admission?.admit ?? (() => Effect.die("the runtime admits"));

export const freePort = Effect.callback<number>((resume) => {
  const server = createTcpServer();

  server.listen({ host: "127.0.0.1", port: 0 }, () => {
    const found = server.address();

    server.close(() => {
      resume(
        found === null || Predicate.isString(found)
          ? Effect.die(`a free port was answered as ${String(found)}`)
          : Effect.succeed(found.port)
      );
    });
  });
});

export const pause = Effect.sleep(Duration.millis(50));

export const eventually = <A, E>(
  read: Effect.Effect<A, E>,
  done: (value: A) => boolean
) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 100; tries += 1) {
      const value = yield* read;

      if (done(value)) {
        return value;
      }

      yield* pause;
    }

    const last = yield* read;

    expect(done(last), `never got there: ${JSON.stringify(last)}`).toBe(true);

    return last;
  });

export const connection = (url: string) =>
  Effect.promise(async () => {
    const socket = connectTls(Number(new URL(url).port), "127.0.0.1");
    const chunks: Buffer[] = [];

    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("error", () => {
      socket.destroy();
    });

    await once(socket, "secureConnect");

    return {
      socket,
      read: () => Buffer.concat(chunks).toString(),
      closedWithin: (wait: Duration.Duration) =>
        Effect.sync(() => socket.closed).pipe(
          Effect.repeat({
            until: (closed) => closed,
            schedule: Schedule.spaced(Duration.millis(10)),
          }),
          Effect.timeoutOption(wait),
          Effect.map(Option.isSome)
        ),
    };
  });

export const emptyAnswer = (read: string) => {
  const end = read.indexOf("\r\n\r\n");
  const head = read.slice(0, end).toLowerCase();
  const body = read.slice(end + 4);

  const whole =
    end !== -1 &&
    ((body === "" && head.includes("\r\ncontent-length: 0")) ||
      (body === "0\r\n\r\n" &&
        head.includes("\r\ntransfer-encoding: chunked")));

  return whole ? read.slice(0, read.indexOf("\r\n")) : `not whole: ${read}`;
};

export const waitFor = (file: string, text: string) =>
  Effect.orElseSucceed(readFile(file), () => "").pipe(
    Effect.repeat({
      until: (contents) => contents.includes(text),
      schedule: Schedule.spaced(Duration.millis(10)),
    })
  );

const dev = {
  name: "dev",
  instance: "0f3a9c1e",
  cpu: 1,
  memoryMiB: 512,
  diskGiB: 10,
};

export const enrolled = Effect.fnUntraced(function* (
  runtime: RuntimeInterface,
  machine: Target
) {
  const provision = yield* provisioner(runtime).pipe(
    Effect.provide(NodeServices.layer)
  );

  yield* provision(machine);

  return connected(runtime);
});

export const freshOn = (as: FakeRuntimeName) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const fake = fakeRuntime({ dir, as });
    const runtime = Context.get(yield* Layer.build(fake.layer), Runtime);

    const { handle } = yield* runtime.make(dev, { _tag: "image", image });

    return {
      runtime,
      fake,
      bin: path.join(dir, "bin"),
      machine: { ...dev, handle },
    };
  });

export const madeOn = (as: FakeRuntimeName) =>
  Effect.gen(function* () {
    const fresh = yield* freshOn(as);

    return {
      ...fresh,
      guest: yield* enrolled(fresh.runtime, fresh.machine),
    };
  });

export const based = madeOn("smolvm");
