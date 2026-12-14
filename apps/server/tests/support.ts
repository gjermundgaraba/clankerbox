import type { Server } from "node:http";
import { createServer } from "node:https";
import path from "node:path";

import { hashToken, readCallers } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  startHost,
  suitePorts,
  hostKeySetup,
} from "@gjermundgaraba/clankerbox-host/testing";
import type {
  FakeRuntimeName,
  TestHost,
} from "@gjermundgaraba/clankerbox-host/testing";
import { planeRange } from "@gjermundgaraba/clankerbox-host/testing/port-slot";
import { Client, RuntimeName, version } from "@gjermundgaraba/clankerbox-sdk";
import type {
  CreateRequest,
  Internal,
  Invalid,
  Machine,
} from "@gjermundgaraba/clankerbox-sdk";
import { http } from "@gjermundgaraba/clankerbox-sdk/node";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { operatorKey } from "@gjermundgaraba/clankerbox-sdk/testing/keys";
import {
  testTls,
  callerToken,
  hostToken,
} from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Context,
  Redacted,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Schema,
  Scope,
} from "effect";
import { HttpServer } from "effect/http";

import { advancing } from "../src/chart.ts";
import * as Checkpoints from "../src/checkpoints.ts";
import { serverLayer } from "../src/composition/server.ts";
import * as Hosts from "../src/hosts.ts";
import type { Member } from "../src/hosts.ts";
import { machineChart } from "../src/machine-chart.ts";
import type { MachineEvent } from "../src/machine-chart.ts";
import * as Machines from "../src/machines.ts";
import * as Sqlite from "../src/platform/sqlite.ts";
import {
  defaultFailedRowsLast,
  defaultHookTimeoutSeconds,
} from "../src/settings.ts";
import type { ServerSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type {
  CannotStart,
  Facts,
  Interface as StoreInterface,
} from "../src/store.ts";
import * as Templates from "../src/templates.ts";

export {
  eventually,
  hostKeySetup,
  pause,
} from "@gjermundgaraba/clankerbox-host/testing";

export const restartedHost = (
  host: TestHost,
  options?: Parameters<typeof startHost>[1]
) =>
  Effect.gen(function* () {
    yield* host.dispose;

    return yield* startHost(host.dir, {
      fake: host.fake,
      id: host.id,
      port: Number(new URL(host.url).port),
      ...options,
    });
  });

export const quiet = Duration.hours(1);

export const runtimes = {
  smolvm: RuntimeName.make("smolvm"),
  tart: RuntimeName.make("tart"),
  fixed: RuntimeName.make("fixed"),
};

type BaseRequest = Extract<CreateRequest, { readonly base: string }>;

export const request = (
  name: string,
  fields?: Partial<BaseRequest>
): BaseRequest => ({
  id: name,
  base: "ubuntu",
  runtime: runtimes.smolvm,
  size: "small",
  ...fields,
});

export const createWithLogin = (client: Client.Interface, name: string) =>
  Effect.andThen(
    client.buildTemplate({
      ...request("unused"),
      template: "keyed",
      setup: { script: `#!/bin/sh\n${hostKeySetup}`, timeoutSeconds: 30 },
    }),
    client.createMachine({ id: name, template: "keyed" })
  );

export const at = ({ state, desired, phase }: Machine) => [
  state,
  desired,
  phase,
];

export const applying = (
  store: StoreInterface,
  name: string,
  event: MachineEvent
) => advancing(store, machineChart)(name, event);

export const patched = (
  store: StoreInterface,
  name: string,
  facts: Partial<Facts>
) =>
  store.advance("machine", name, (row) => ({
    next: { ...row, ...facts },
    finish: false,
  }));

export interface Started {
  readonly url: string;
  readonly machines: Machines.Interface;
  readonly checkpoints: Checkpoints.Interface;
  readonly templates: Templates.Interface;
  readonly store: StoreInterface;
  readonly crash: Effect.Effect<void>;
}

export interface Plane {
  readonly dir: string;
  readonly stateDir: string;
  readonly hosts: readonly TestHost[];
  readonly settings: ServerSettings;
  readonly start: (
    port?: number
  ) => Effect.Effect<Started, CannotStart | Internal | Invalid>;
}

const started = (
  settings: ServerSettings & { readonly callers: string | undefined },
  port: number,
  logger: Logger.Logger<unknown, unknown> | undefined
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();

    const context = yield* Layer.buildWithScope(
      serverLayer(settings, {
        address: "127.0.0.1",
        port,
        tls: testTls,
        callers:
          settings.callers === undefined
            ? [{ name: "cli", hash: hashToken(Redacted.value(callerToken)) }]
            : yield* readCallers(settings.callers).pipe(
                Effect.provide(NodeServices.layer)
              ),
      }).pipe(
        Layer.provideMerge(Logger.layer(logger === undefined ? [] : [logger])),
        Layer.provide(http),
        Layer.provide(NodeServices.layer)
      ),
      scope
    );

    const served: Started = {
      url: HttpServer.formatAddress(
        Context.get(context, HttpServer.HttpServer).address
      ).replace("http:", "https:"),
      machines: Context.get(context, Machines.Machines),
      checkpoints: Context.get(context, Checkpoints.Checkpoints),
      templates: Context.get(context, Templates.Templates),
      store: Context.get(context, Store),
      crash: Scope.close(scope, Exit.void),
    };

    return served;
  });

export const services = (
  planned: Pick<Plane, "settings">,
  machines: (real: Machines.Interface) => Machines.Interface
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { settings } = planned;

    const context = yield* Layer.buildWithScope(
      Checkpoints.layer(settings).pipe(
        Layer.provide(
          Layer.effect(
            Machines.Machines,
            Effect.gen(function* () {
              return machines(yield* Machines.Machines);
            })
          )
        ),
        Layer.provideMerge(Machines.layer(settings)),
        Layer.provideMerge(Hosts.layer(settings.hosts)),
        Layer.provideMerge(Sqlite.layer(settings)),
        Layer.provide(http),
        Layer.provide(NodeServices.layer)
      ),
      scope
    );

    return {
      checkpoints: Context.get(context, Checkpoints.Checkpoints),
      store: Context.get(context, Store),
      crash: Scope.close(scope, Exit.void),
    };
  });

let nextRange = 0;

const portRange = () => {
  const { planes } = suitePorts;

  const first =
    planes.first +
    (nextRange % ((planes.last - planes.first + 1) / planeRange)) * planeRange;

  nextRange += 1;

  return { first, last: first + planeRange - 1 };
};

export const plane = (options?: {
  readonly hosts?: ReadonlyArray<{
    readonly id: string;
    readonly as?: FakeRuntimeName;
    readonly options?: Parameters<typeof startHost>[1];
    readonly token?: Redacted.Redacted;
  }>;
  readonly draining?: readonly string[];
  readonly recheck?: Duration.Duration;
  readonly failedRowsLast?: Duration.Duration;
  readonly hookTimeoutSeconds?: number;
  readonly runtime?: Parameters<typeof startHost>[1];
  readonly logger?: Logger.Logger<unknown, unknown>;
  readonly members?: readonly Member[];
  readonly callers?: string;
}) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const members = options?.hosts ?? [{ id: "smolvm" }];

    const hosts = yield* Effect.forEach(members, ({ id, as, options: own }) =>
      startHost(path.join(dir, id), {
        id,
        ...(as === undefined ? {} : { as }),
        ports: portRange(),
        ...options?.runtime,
        ...own,
      })
    );

    yield* Effect.addFinalizer(() =>
      Effect.forEach(hosts, ({ dispose }) => dispose, { discard: true })
    );

    const stateDir = path.join(dir, "server");

    const settings: ServerSettings = {
      stateDir,
      hosts: [
        ...hosts.map(({ id, url }, index) => {
          const token = members[index]?.token;

          return {
            id,
            ...(path.isAbsolute(url)
              ? { socket: url }
              : { url, token: token ?? hostToken }),
            draining: options?.draining?.includes(id) === true,
          };
        }),
        ...(options?.members ?? []),
      ],
      recheck: options?.recheck ?? quiet,
      failedRowsLast: options?.failedRowsLast ?? defaultFailedRowsLast,
      authorizedKeys: `${operatorKey}\n`,
      hookTimeoutSeconds:
        options?.hookTimeoutSeconds ?? defaultHookTimeoutSeconds,
    };

    const plan: Plane = {
      dir,
      stateDir,
      hosts,
      settings,
      start: (port = 0) =>
        started(
          { ...settings, callers: options?.callers },
          port,
          options?.logger
        ),
    };

    return plan;
  });

export const running = (options?: Parameters<typeof plane>[0]) =>
  Effect.gen(function* () {
    const planned = yield* plane(options);
    const served = yield* planned.start();

    yield* Effect.addFinalizer(() => served.crash);

    return { ...planned, ...served };
  });

export const clientOf = (
  url: string,
  options?: Client.Options & { readonly token?: Redacted.Redacted }
) =>
  Client.make({ url, token: options?.token ?? callerToken }, options).pipe(
    Effect.provide(http)
  );

export const firstHost = (served: Pick<Plane, "hosts">): TestHost => {
  const [host] = served.hosts;

  if (host === undefined) {
    throw new Error("a plane without a host");
  }

  return host;
};

export const withClient = (options?: Parameters<typeof running>[0]) =>
  Effect.gen(function* () {
    const served = yield* running(options);
    const client = yield* clientOf(served.url);

    return { ...served, client, host: firstHost(served) };
  });

export const machineNames = (served: Pick<Started, "store">) =>
  Effect.map(served.store.machines, (rows) => rows.map(({ name }) => name));

export const callsTo = (host: TestHost, operation: string) =>
  host.fake.calls.filter((call) => call.startsWith(`${operation} `));

export const stubInfo = {
  id: "old",
  traits: {
    runtime: "smolvm",
    sizes: ["small"],
  },
  version,
  runtimeVersion: "fake",
  bases: ["ubuntu"],
  images: { ubuntu: "ubuntu" },
  boot: "b00t",
  pin: "fake 1",
  builds: false,
};

export const stubHost = (
  status: number,
  body: unknown,
  asked: string[] = [],
  answer: () => unknown = () => body
) =>
  Effect.acquireRelease(
    Effect.callback<Server>((resume) => {
      const server = createServer(testTls, (incoming, response) => {
        asked.push(incoming.url ?? "");
        response.writeHead(status, { "content-type": "application/json" });
        response.end(
          JSON.stringify(incoming.url === "/host/readHost" ? answer() : [])
        );
      });

      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.callback<undefined>((resume) => {
        server.close(() => {
          resume(Effect.undefined);
        });
      })
  ).pipe(
    Effect.map((server) => {
      const { port } = Schema.decodeUnknownSync(
        Schema.Struct({ port: Schema.Finite })
      )(server.address(), { onExcessProperty: "ignore" });

      return `https://127.0.0.1:${port}`;
    })
  );
