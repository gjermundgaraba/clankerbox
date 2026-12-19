import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { mkdir, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Console,
  Context,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Queue,
  Schema,
  Stream,
} from "effect";
import type { Scope, Duration } from "effect";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerResponse,
} from "effect/http";

import { hostLayer } from "../src/composition/host.ts";
import * as Boat from "../src/platform/boat/boat.ts";
import { fakeBoat, fakeBoatSsh, image } from "./fake-boat.ts";
import type { Faults } from "./runtime-contract.ts";
import { hostConfig } from "./support.ts";

export const Fault = Schema.TaggedUnion({
  drift: { machine: Schema.String },
  "land-late": {},
  "release-late": {},
  quota: { on: Schema.Boolean },
  "drop-answer": { call: Schema.Literals(["make", "delete"]) },
});

export type Fault = typeof Fault.Type;

const decodeFault = Schema.decodeUnknownEffect(Schema.fromJsonString(Fault));

export const Answer = Schema.Struct({
  took: Schema.Boolean,
  said: Schema.String,
});

export type Answer = typeof Answer.Type;

const refused = (said: string): Answer => ({ took: false, said });

export interface Faulted {
  readonly name: string;
  readonly faults: Omit<Faults, "dropAnswer"> & Partial<Faults>;
  readonly drift:
    | {
        readonly _tag: "by-name";
        readonly running: (machine: string) => string | undefined;
      }
    | { readonly _tag: "never"; readonly because: string };
  readonly sweeps: boolean;
}

export const taking = (faulted: Faulted) => {
  let release: Effect.Effect<boolean> | undefined;

  return (fault: Fault): Effect.Effect<Answer> =>
    Fault.match(fault, {
      drift: ({ machine }) => {
        if (faulted.drift._tag === "never") {
          return Effect.succeed(refused(faulted.drift.because));
        }

        const instance = faulted.drift.running(machine);

        return instance === undefined
          ? Effect.succeed(
              refused(`${faulted.name} has no running machine ${machine}`)
            )
          : Effect.as(faulted.faults.drift(instance), {
              took: true,
              said: `${faulted.name} stopped ${machine} (${instance}) on its own`,
            });
      },
      "land-late": () =>
        Effect.gen(function* () {
          if (!faulted.sweeps) {
            return refused("this runtime never sweeps late machines");
          }

          if (release !== undefined) {
            return refused("release the pending late make first");
          }

          release = yield* faulted.faults.landLate;

          return { took: true, said: "next make lands only on release-late" };
        }),
      "release-late": () =>
        Effect.gen(function* () {
          if (release === undefined || !(yield* release)) {
            return refused("no late make to release yet");
          }

          release = undefined;

          return { took: true, said: "released late make" };
        }),
      quota: ({ on }) =>
        Effect.as(faulted.faults.quota(on), {
          took: true,
          said: `${faulted.name} turned its quota ${on ? "on" : "off"}`,
        }),
      "drop-answer": ({ call }) =>
        faulted.faults.dropAnswer === undefined
          ? Effect.succeed(refused("use boat to drop a provider reply"))
          : Effect.as(faulted.faults.dropAnswer(call), {
              took: true,
              said: `${faulted.name} drops its answer to the next ${call}`,
            }),
    });
};

const doorbell = Stream.callback<undefined>((queue) => {
  const ring = () => {
    Queue.offerUnsafe(queue, undefined);
  };

  return Effect.acquireRelease(
    Effect.sync(() => process.on("SIGUSR2", ring)),
    () => Effect.sync(() => process.off("SIGUSR2", ring))
  );
});

const published = (file: string, text: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.andThen(
      write(`${file}.part`, `${text}\n`),
      fs.rename(`${file}.part`, file)
    )
  );

export interface Served {
  readonly url: string;
  readonly runtime: string;
  readonly take: (fault: Fault) => Effect.Effect<Answer>;
}

export const serveHost = <E, R>(
  run: string,
  id: string,
  start: (socket: string) => Effect.Effect<Served, E, R>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const hosts = path.join(run, "hosts");
    const url = path.join(hosts, `${id}.url`);
    const pid = path.join(hosts, `${id}.pid`);
    const request = path.join(hosts, `${id}.fault`);

    yield* Effect.forEach([path.join(run, "evidence"), hosts], mkdir);

    const host = yield* start(path.join(run, `${id}.sock`));

    yield* Effect.addFinalizer(() =>
      fs.remove(pid, { force: true }).pipe(Effect.ignore)
    );

    const answered = Effect.gen(function* () {
      const text = yield* fs.readFileString(request);

      yield* fs.remove(request);

      return yield* host.take(yield* decodeFault(text));
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          refused(`host ${id} couldn't read its fault: ${error.message}`)
        )
      ),
      Effect.tap(({ said }) => Effect.logInfo(`fault: ${said}`)),
      Effect.flatMap(({ took, said }) =>
        published(`${request}.${took ? "ok" : "refused"}`, said)
      ),
      Effect.orDie
    );

    yield* Effect.forkScoped(Stream.runForEach(doorbell, () => answered));
    yield* Console.log(`ready ${host.runtime} host ${id} at ${host.url}`);
    yield* published(url, host.url);
    yield* published(pid, String(process.pid));

    return yield* Effect.never;
  });

export const runServe = <E>(
  program: Effect.Effect<never, E, Scope.Scope | NodeServices.NodeServices>
) => {
  NodeRuntime.runMain(
    program.pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  );
};

const filesOf = (run: string) => {
  const home = path.join(run, "boat");

  return {
    home,
    url: path.join(home, "url"),
    control: path.join(home, "control"),
    key: path.join(home, "key"),
    pid: path.join(run, "hosts", "boat-api.pid"),
    calls: path.join(run, "evidence", "boat-calls.txt"),
    requests: path.join(run, "evidence", "boat-requests.jsonl"),
  };
};

const fakeApi = (run: string, keepsStoppedFor: Duration.Duration | undefined) =>
  Effect.gen(function* () {
    const files = filesOf(run);

    yield* mkdir(files.home);

    const fake = yield* fakeBoat({
      dir: path.join(files.home, "api"),
      keepsStoppedFor,
      onCall: (line, request) => {
        appendFileSync(files.calls, `${line}\n`);
        appendFileSync(files.requests, `${JSON.stringify(request)}\n`);
      },
    });

    const take = taking({
      name: "the fake boat API",
      faults: fake.faults,
      drift: {
        _tag: "by-name",
        running: (machine) =>
          [...fake.sandboxes.values()].find(
            ({ name, running }) => name === machine && running
          )?.labels[Boat.instanceLabel],
      },
      sweeps: true,
    });

    const control = yield* Layer.build(
      HttpRouter.serve(
        HttpRouter.add("POST", "/", (request) =>
          request.text.pipe(
            Effect.flatMap(decodeFault),
            Effect.flatMap(take),
            Effect.catch((error) =>
              Effect.succeed(refused(`no fault: ${error.message}`))
            ),
            Effect.map((answer) => HttpServerResponse.jsonUnsafe(answer))
          )
        )
      ).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(() => createServer(), {
            host: "127.0.0.1",
            port: 0,
          })
        )
      )
    );

    yield* write(files.key, `${fake.apiKey}\n`);
    yield* published(
      files.control,
      HttpServer.formatAddress(
        Context.get(control, HttpServer.HttpServer).address
      )
    );
    yield* published(files.url, fake.url);
    yield* published(files.pid, String(process.pid));
    yield* Console.log(`ready fake boat API at ${fake.url}`);

    return yield* Effect.never;
  });

const apiOf = (run: string) =>
  Effect.gen(function* () {
    const files = filesOf(run);
    const fs = yield* FileSystem.FileSystem;

    const read = (file: string) =>
      Effect.map(fs.readFileString(file), (text) => text.trim());

    return {
      url: yield* read(files.url),
      control: yield* read(files.control),
      key: yield* read(files.key),
      keyFile: files.key,
    };
  });

const boatHost = (run: string, id: string, budget: string | undefined) =>
  serveHost(run, id, (socket) =>
    Effect.gen(function* () {
      if (budget !== undefined) {
        yield* Console.log(
          `host ${id} takes no RAM budget: its room is its account's limits`
        );
      }

      const api = yield* apiOf(run);
      yield* mkdir(path.join(run, "runtimes", id));

      const config = hostConfig(
        path.join(run, "runtimes", id, "state"),
        id,
        new Map([["ubuntu", image]])
      );

      const context = yield* Layer.build(
        hostLayer(
          config,
          Boat.layer({ apiKeyFile: api.keyFile, api: api.url }, config).pipe(
            Layer.provide(fakeBoatSsh(api.url, api.key))
          ),
          { socket }
        ).pipe(
          Layer.provideMerge(NodeHttpClient.layerNodeHttp),
          Layer.provideMerge(
            Logger.layer([Logger.consolePretty({ colors: false })])
          )
        )
      );

      const http = Context.get(context, HttpClient.HttpClient);

      const take = (fault: Fault) =>
        http
          .execute(
            HttpClientRequest.post(api.control).pipe(
              HttpClientRequest.bodyJsonUnsafe(fault)
            )
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Answer)),
            Effect.catch((error) =>
              Effect.succeed(
                refused(`the fake boat API didn't answer: ${error.message}`)
              )
            )
          );

      return {
        url: socket,
        runtime: "boat",
        take,
      };
    })
  );

export const serveBoat = (keepsStoppedFor?: Duration.Duration) => {
  const [runArg, second, , budget] = process.argv.slice(2);

  runServe(
    Effect.gen(function* () {
      if (runArg === undefined || second === undefined) {
        return yield* Effect.die(
          `usage: serve.ts <run-dir> <host-id> [boat] [ram-budget-mib], or serve.ts <run-dir> --api`
        );
      }

      const run = path.resolve(runArg);

      return yield* second === "--api"
        ? fakeApi(run, keepsStoppedFor)
        : boatHost(run, second, budget);
    })
  );
};
