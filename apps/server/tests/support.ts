import path from "node:path";

import { lanes } from "@clankerbox/serving";
import { hashToken, mintToken, readCallers } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { eventually, startHost } from "@gjermundgaraba/clankerbox-host/testing";
import type {
  FakeRuntimeName,
  TestHost,
} from "@gjermundgaraba/clankerbox-host/testing";
import { Client } from "@gjermundgaraba/clankerbox-sdk";
import type {
  SnapshotRequest,
  Hooks,
  Machine,
} from "@gjermundgaraba/clankerbox-sdk";
import { http, session } from "@gjermundgaraba/clankerbox-sdk/node";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  testTls,
  callerToken,
} from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Context,
  Redacted,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Option,
  Scope,
} from "effect";
import type { HttpClient } from "effect/http";
import { HttpServer } from "effect/http";

import { advancing } from "../src/chart.ts";
import { update } from "../src/composition/membership.ts";
import { serverLayer } from "../src/composition/server.ts";
import { Endpoints } from "../src/endpoints.ts";
import * as Hosts from "../src/hosts.ts";
import { machineChart } from "../src/machine-chart.ts";
import type { MachineEvent } from "../src/machine-chart.ts";
import * as Machines from "../src/machines.ts";
import { defaultFailedRowsLast } from "../src/settings.ts";
import type { ServerSettings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Facts, Interface as StoreInterface } from "../src/store.ts";
import { standard } from "./resources.ts";

export { eventually, pause } from "@gjermundgaraba/clankerbox-host/testing";

export const stubLink = (
  id: string,
  transport: HttpClient.HttpClient,
  valid = () => true
) =>
  Hosts.linkTo(
    id,
    {
      read: transport,
      wait: transport,
      change: transport,
      session: transport,
      watch: transport,
    },
    lanes,
    valid
  );

export const quiet = Duration.hours(1);

export const web: SnapshotRequest = {
  name: "web",
  source: { type: "base", platform: "linux", name: "ubuntu" },
  ...standard,
};

export const request = { snapshot: web.name, ...standard };

export const awaitFile = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    eventually(fs.exists(file), Boolean)
  );

export const marker = (file: string, label: string, then = ":") =>
  ({
    argv: [
      "/bin/sh",
      "-ec",
      `echo "$0:$CBX_PASS" >>"$1"; ${then}`,
      label,
      file,
    ],
    timeoutSeconds: 30,
  }) as const;

export const leaveHook = (file: string, action: string, expected = "private") =>
  ({
    argv: [
      "/bin/sh",
      "-ec",
      'case "$CBX_LEAVE" in "") echo "$0:";; "$2") echo "$0:env";; *) echo "$0:wrong";; esac >>"$1"',
      action,
      file,
      expected,
    ],
    timeoutSeconds: 30,
  }) as const;

export const createHooked = Effect.fnUntraced(function* (
  client: Client.Interface,
  hooks: Hooks
) {
  yield* client.saveHooks(hooks);

  return (yield* client.createMachine({ ...request, hooks: hooks.name }))
    .machine.id;
});

export const seed = Effect.fnUntraced(function* (
  client: Client.Interface,
  spec: SnapshotRequest = web
) {
  const { id } = yield* client.createSnapshot(spec);
  yield* eventually(
    client.getOperation({ id }),
    (op) => op.status === "published" && !op.cleanupPending
  );
});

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

type HostOptions = Omit<
  NonNullable<Parameters<typeof startHost>[1]>,
  "id" | "controlPlane" | "token"
>;

interface Member {
  readonly id: string;
  readonly token: Redacted.Redacted;
}

interface Options extends Pick<ServerSettings, "publish" | "idleStopSeconds"> {
  readonly hosts?: ReadonlyArray<{
    readonly id: string;
    readonly as?: FakeRuntimeName;
    readonly options?: HostOptions;
  }>;
  readonly members?: readonly Member[];
  readonly draining?: readonly string[];
  readonly recheck?: Duration.Duration;
  readonly failedRowsLast?: Duration.Duration;
  readonly runtime?: HostOptions;
  readonly logger?: Logger.Logger<unknown, unknown>;
  readonly callers?: string;
  readonly socket?: string;
}

const started = Effect.fnUntraced(function* (
  settings: ServerSettings,
  port: number,
  { callers, logger, socket }: Options
) {
  const scope = yield* Scope.fork(yield* Effect.scope);

  const listen =
    socket === undefined
      ? {
          address: "127.0.0.1",
          port,
          tls: testTls,
          callers:
            callers === undefined
              ? [{ name: "cli", hash: hashToken(Redacted.value(callerToken)) }]
              : yield* readCallers(callers),
        }
      : { socket };

  const context = yield* Layer.buildWithScope(
    serverLayer(settings, listen).pipe(
      Layer.provideMerge(Logger.layer(logger === undefined ? [] : [logger])),
      Layer.provide(http),
      Layer.provide(NodeServices.layer)
    ),
    scope
  );

  return {
    url: HttpServer.formatAddress(
      Context.get(context, HttpServer.HttpServer).address
    ).replace("http:", "https:"),
    httpPort: Context.get(context, Endpoints).httpPort,
    machines: Context.get(context, Machines.Machines),
    store: Context.get(context, Store),
    registry: Context.get(context, Hosts.Hosts),
    scope,
    crash: Scope.close(scope, Exit.void),
  };
});

export type Started = Effect.Success<ReturnType<typeof started>>;

export const verifierOf = (token: Redacted.Redacted) =>
  Buffer.from(hashToken(Redacted.value(token))).toString("hex");

export const running = Effect.fnUntraced(function* (options: Options = {}) {
  const dir = yield* scratch;
  const stateDir = path.join(dir, "server");
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(stateDir, { mode: 0o700 });
  yield* fs.writeFileString(path.join(stateDir, "hosts"), "", { mode: 0o600 });

  const assigned = (options.hosts ?? [{ id: "smolvm" }]).map((host) => ({
    ...host,
    token: mintToken("host", host.id).token,
  }));

  for (const { id, token } of [...assigned, ...(options.members ?? [])]) {
    yield* update(stateDir, {
      action: "approve",
      id,
      verifier: verifierOf(token),
    });
  }

  for (const id of options.draining ?? []) {
    yield* update(stateDir, { action: "drain", id });
  }

  const settings: ServerSettings = {
    stateDir,
    ...(options.publish === undefined ? {} : { publish: options.publish }),
    idleStopSeconds: options.idleStopSeconds,
    recheck: options.recheck ?? quiet,
    failedRowsLast: options.failedRowsLast ?? defaultFailedRowsLast,
  };

  const boots = new Map<string, string>();
  const first = yield* started(settings, 0, options);
  let current = first;

  const ready = (id: string) =>
    current.scope.state._tag === "Closed"
      ? Effect.void
      : eventually(
          Effect.option(current.registry.read(id)).pipe(
            Effect.provide(
              Logger.layer(options.logger === undefined ? [] : [options.logger])
            )
          ),
          (info) => Option.getOrUndefined(info)?.boot === boots.get(id)
        );

  const start = Effect.fnUntraced(function* (
    publish: NonNullable<ServerSettings["publish"]> = settings.publish ?? {}
  ) {
    current = yield* started(
      { ...settings, publish },
      Number(new URL(first.url).port),
      options
    );

    for (const id of boots.keys()) {
      yield* ready(id);
    }

    return current;
  });

  const controlPlane =
    options.socket === undefined
      ? { url: first.url }
      : { socket: options.socket };

  const hosts = yield* Effect.forEach(
    assigned,
    Effect.fnUntraced(function* ({ id, token, as, options: own }) {
      const dial = Effect.fnUntraced(function* (fake?: TestHost["fake"]) {
        const host = yield* startHost(path.join(dir, id), {
          ...(as === undefined ? {} : { as }),
          ...options.runtime,
          ...own,
          ...(fake === undefined ? {} : { fake }),
          id,
          controlPlane,
          token,
        });

        boots.set(id, host.operations.boot);
        yield* ready(id);

        return {
          ...host,
          dispose: Effect.andThen(host.dispose, () => {
            boots.delete(id);

            return Effect.asVoid(ready(id));
          }),
        };
      });

      return { ...(yield* dial()), token, dial };
    })
  );

  return {
    ...first,
    dir,
    stateDir,
    settings,
    hosts,
    start,
  };
});

type Host = Effect.Success<ReturnType<typeof running>>["hosts"][number];

export const restartedHost = Effect.fnUntraced(function* (host: Host) {
  yield* host.dispose;

  return { ...host, ...(yield* host.dial(host.fake)) };
});

export const clientOf = (
  url: string,
  options?: Client.Options & { readonly token?: Redacted.Redacted }
) =>
  Client.make({ url, token: options?.token ?? callerToken }, options).pipe(
    Effect.provide(http)
  );

export const sessionAt = (url: string, id: string) =>
  session({ url, token: callerToken }, id);

export const firstHost = (served: {
  readonly hosts: readonly Host[];
}): Host => {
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

export const sessionMachine = Effect.gen(function* () {
  const { client, host, url } = yield* withClient();

  yield* seed(client);

  const {
    machine: { id },
  } = yield* client.createMachine(request);

  const root = host.fake.root(id);

  if (root === undefined) {
    return yield* Effect.die("no machine disk");
  }

  return { client, host, id, root, connect: sessionAt(url, id) };
});

export const shippedMachine = Effect.gen(function* () {
  const socket = process.env["CLANKERBOX_TEST_SOCKET"];
  const id = process.env["CLANKERBOX_TEST_MACHINE"];

  if (process.env["CLANKERBOX_LIVE"] === "1") {
    if (socket === undefined || id === undefined) {
      return yield* Effect.die(
        "a live session needs a test socket and machine"
      );
    }

    return { connect: session({ socket }, id), dir: "/tmp" };
  }

  const { connect, root } = yield* sessionMachine;

  return { connect, dir: root };
});

export const callsTo = (host: TestHost, operation: string) =>
  host.fake.calls.filter((call) => call.startsWith(`${operation} `));
