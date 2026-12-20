import { appendFileSync } from "node:fs";
import path from "node:path";

import { mintToken } from "@clankerbox/serving/callers";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { mkdir, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Console,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Queue,
  Redacted,
  Schema,
} from "effect";
import type { Scope, Duration } from "effect";

import { hostLayer } from "../src/composition/host.ts";
import * as Boat from "../src/platform/boat/boat.ts";
import { fakeBoat, fakeBoatSsh, image } from "./fake-boat.ts";
import type { Faults } from "./runtime-contract.ts";
import { hostConfig } from "./support.ts";

const Fault = Schema.TaggedUnion({
  drift: { machine: Schema.String },
  "land-late": {},
  "release-late": {},
  quota: { on: Schema.Boolean },
  "drop-answer": { call: Schema.Literals(["make", "delete"]) },
});

type Fault = typeof Fault.Type;

const decodeFault = Schema.decodeUnknownEffect(Schema.fromJsonString(Fault));

interface Answer {
  readonly took: boolean;
  readonly said: string;
}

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

const published = (file: string, text: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.andThen(
      write(`${file}.part`, `${text}\n`),
      fs.rename(`${file}.part`, file)
    )
  );

type Take = (fault: Fault) => Effect.Effect<Answer>;

const receive = Effect.fnUntraced(function* (
  run: string,
  id: string,
  take: Take
) {
  const fs = yield* FileSystem.FileSystem;
  const request = path.join(run, "hosts", `${id}.fault`);
  const queue = yield* Queue.unbounded<undefined>();

  const ring = () => {
    Queue.offerUnsafe(queue, undefined);
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => process.on("SIGUSR2", ring)),
    () => Effect.sync(() => process.off("SIGUSR2", ring))
  );

  const answered = Effect.gen(function* () {
    const text = yield* fs.readFileString(request);

    yield* fs.remove(request);

    return yield* take(yield* decodeFault(text));
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(refused(`${id} couldn't read its fault: ${error.message}`))
    ),
    Effect.tap(({ said }) => Effect.logInfo(`fault: ${said}`)),
    Effect.flatMap(({ took, said }) =>
      published(`${request}.${took ? "ok" : "refused"}`, said)
    ),
    Effect.orDie
  );

  yield* Effect.forkScoped(
    Effect.forever(Effect.andThen(Queue.take(queue), answered))
  );
});

export interface Served {
  readonly runtime: string;
  readonly take?: Take;
}

const credential = Effect.fnUntraced(function* (hosts: string, id: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(hosts, `${id}.token`);

  if (process.env["CLANKERBOX_FAKE_JOIN"] !== "1") {
    return Redacted.make(yield* fs.readFileString(file));
  }

  const { token, hash } = mintToken("host", id);
  yield* fs.writeFileString(file, Redacted.value(token), {
    flag: "wx",
    mode: 0o600,
  });
  yield* published(
    path.join(hosts, `${id}.verifier`),
    Buffer.from(hash).toString("hex")
  );

  return token;
});

export const serveHost = <E, R>(
  run: string,
  id: string,
  start: (
    controlPlane: { readonly socket: string },
    token: Redacted.Redacted
  ) => Effect.Effect<Served, E, R>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const hosts = path.join(run, "hosts");
    const pid = path.join(hosts, `${id}.pid`);

    yield* Effect.forEach([path.join(run, "evidence"), hosts], mkdir);

    const host = yield* start(
      { socket: path.join(hosts, `${id}.sock`) },
      yield* credential(hosts, id)
    );

    yield* Effect.addFinalizer(() =>
      fs.remove(pid, { force: true }).pipe(Effect.ignore)
    );

    if (host.take) {
      yield* receive(run, id, host.take);
    }

    yield* Console.log(`started ${host.runtime} host ${id}`);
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

    yield* receive(run, "boat-api", take);
    yield* write(files.key, `${fake.apiKey}\n`);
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
      key: yield* read(files.key),
      keyFile: files.key,
    };
  });

const boatHost = (run: string, id: string, budget: string | undefined) =>
  serveHost(run, id, (controlPlane, token) =>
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

      yield* Layer.build(
        hostLayer(
          config,
          Boat.layer({ apiKeyFile: api.keyFile, api: api.url }, config).pipe(
            Layer.provide(fakeBoatSsh(api.url, api.key))
          ),
          controlPlane,
          token
        ).pipe(
          Layer.provide(NodeHttpClient.layerNodeHttp),
          Layer.provide(Logger.layer([Logger.consolePretty({ colors: false })]))
        )
      );

      return {
        runtime: "boat",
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
