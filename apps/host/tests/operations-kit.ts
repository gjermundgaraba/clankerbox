import { createHash } from "node:crypto";
import path from "node:path";

import { HostSession } from "@clankerbox/host-contract";
import type {
  MachineRef,
  Operation,
  Report,
  Source,
  Step,
} from "@clankerbox/host-contract";
import { Client, Internal } from "@gjermundgaraba/clankerbox-sdk";
import type { Setup } from "@gjermundgaraba/clankerbox-sdk";
import { exec, http } from "@gjermundgaraba/clankerbox-sdk/node";
import { sessionClient } from "@gjermundgaraba/clankerbox-sdk/session-http";
import { exists, scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { session } from "@gjermundgaraba/clankerbox-sdk/testing/session";
import { hostToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
} from "effect";

import * as Operations from "../src/operations.ts";
import * as Relay from "../src/platform/relay.ts";
import * as Reach from "../src/reach.ts";
import { Handle, Runtime } from "../src/runtime.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type { FakeRuntime, FakeRuntimeName } from "./fake-runtime.ts";
import { image, pause, suitePorts } from "./support.ts";

export const firstPort = suitePorts.published.first;

export const relayPorts = suitePorts.operations.first;

export const freePorts: ReadonlyMap<FakeRuntimeName, string> = new Map([
  ["smolvm", "ubuntu"],
  ["tart", "macos"],
]);

export interface RunnerOptions {
  readonly fake?: FakeRuntime;
  readonly as?: FakeRuntimeName;
  readonly ramBudgetMib?: number;
  readonly ports?: number;
  readonly binds?: (port: number) => Effect.Effect<boolean, Internal>;
  readonly relayed?: boolean;
  readonly runtime?: (fake: Runtime["Service"]) => Runtime["Service"];
}

export const runner = (options?: RunnerOptions) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const faked = options?.as ?? "smolvm";

    const fake =
      options?.fake ??
      fakeRuntime({
        dir,
        as: faked,
        ramBudgetMib: options?.ramBudgetMib,
        relayed: options?.relayed,
      });

    const first = options?.relayed === true ? relayPorts : firstPort;
    const binds = options?.binds;

    const operations = yield* Layer.build(
      Operations.layer({
        id: faked,
        bases: new Map([[freePorts.get(faked) ?? "ubuntu", image]]),
      }).pipe(
        Layer.provide(
          Reach.layer("127.0.0.1", {
            first,
            last: first + (options?.ports ?? 10) - 1,
          })
        ),
        Layer.provideMerge(
          options?.runtime === undefined
            ? fake.layer
            : Layer.effect(Runtime, Effect.map(Runtime, options.runtime)).pipe(
                Layer.provide(fake.layer)
              )
        ),
        Layer.provide(
          binds === undefined
            ? Relay.layer
            : Layer.succeed(Reach.Relays, {
                bind: (_, port) =>
                  Effect.map(binds(port), (bound) =>
                    bound ? Option.some(() => Effect.void) : Option.none()
                  ),
              })
        )
      )
    ).pipe(Effect.map(Context.get(Operations.Operations)));

    return { dir, fake, operations };
  });

export type Runner = Effect.Success<ReturnType<typeof runner>>;

export const ref = (
  name: string,
  fields?: Partial<MachineRef>
): MachineRef => ({
  name,
  instance: `${name}-instance`,
  cpu: 1,
  memoryMiB: 1024,
  diskGiB: 10,
  ...fields,
});

export const runningCommand = Effect.fnUntraced(function* (
  url: string,
  machine: MachineRef,
  trap: string
) {
  const options = yield* Client.transport({ url, token: hostToken }, "host");

  const open = yield* Effect.provideContext(
    sessionClient(options, HostSession),
    yield* Layer.build(http)
  );

  const connected = yield* session(open({ machine }));
  const ready = yield* Deferred.make<undefined>();

  const command = yield* Effect.forkChild(
    exec(connected, {
      argv: [
        "/bin/sh",
        "-c",
        `trap '${trap}' TERM; echo ready; sleep 30 & wait`,
      ],
      stdout: () => Effect.asVoid(Deferred.succeed(ready, undefined)),
      stderr: () => Effect.void,
    })
  );

  yield* Effect.raceFirst(
    Deferred.await(ready),
    Effect.andThen(
      Fiber.join(command),
      Effect.die("command exited before ready")
    )
  );

  return command;
});

export const reached = (port: number) => ({ port });

export const portIn = ({ port }: MachineRef) => port ?? 0;

export const keptByRuntime = (host: Runner, name: string) => {
  host.fake.hold({
    state: "running",
    name,
    root: "",
    instance: `${name}-instance`,
    handle: Handle.make(`held-${name}`),
  });
};

export const copyRef = (name: string) =>
  ref(name, { instance: createHash("md5").update(name).digest("hex") });

export const publishing: Step = {
  _tag: "publish",
  machine: ref("dev"),
  copy: copyRef("build"),
};

export const stored = (host: Runner, name: string) =>
  exists(path.join(host.dir, "copies", copyRef(name).instance));

export const ofBuild = (host: Runner) =>
  host.fake.calls.filter((call) => call.endsWith(" build"));

export const makes = (
  name: string,
  fields?: {
    readonly machine?: Partial<MachineRef>;
    readonly source?: Source;
    readonly setup?: Setup;
    readonly authorizedKeys?: string;
    readonly taken?: readonly number[];
    readonly machines?: readonly MachineRef[];
  }
): Step => ({
  _tag: "make",
  machine: ref(name, fields?.machine),
  source: fields?.source ?? {
    _tag: "base",
    base: "ubuntu",
    binding: createHash("sha256").update(image).digest("hex"),
  },
  ...(fields?.source === undefined || fields.setup !== undefined
    ? { builder: fields?.setup === undefined ? {} : { setup: fields.setup } }
    : {}),
  ...(fields?.authorizedKeys === undefined
    ? {}
    : { authorizedKeys: fields.authorizedKeys }),
  taken: fields?.taken ?? [],
  machines: fields?.machines ?? [],
});

let delivered = 0;

export const scopeOf = (step: Step): Operation["scope"] =>
  "copy" in step
    ? { resource: "copy", name: step.copy.name }
    : { resource: "machine", name: step.machine.name };

export const delivery = (step: Step, sequence = 1): Omit<Operation, "boot"> => {
  delivered += 1;

  return { id: `op-${delivered}`, scope: scopeOf(step), sequence, step };
};

export const deliver = (
  { operations }: Pick<Runner, "operations">,
  operation: Omit<Operation, "boot">
) => operations.run({ ...operation, boot: operations.boot });

export const ended = ({ operations }: Pick<Runner, "operations">, id: string) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 200; tries += 1) {
      const report = yield* operations.wait(id);

      if (report.status !== "running") {
        return report;
      }

      yield* pause;
    }

    return yield* Effect.die(`operation ${id} never ended`);
  });

export const finished = (
  host: Pick<Runner, "operations">,
  step: Step,
  sequence = 1
) =>
  Effect.gen(function* () {
    const operation = delivery(step, sequence);

    yield* deliver(host, operation);

    return yield* ended(host, operation.id);
  });

export const stillRunning = ({ operations }: Runner, id: string) =>
  Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(operations.wait(id));

    yield* pause;

    const answered = waiting.pollUnsafe() !== undefined;

    yield* Fiber.interrupt(waiting);

    return !answered;
  });

export const counted = (calls: readonly string[], call: string) =>
  calls.filter((seen) => seen === call).length;

export const capturing = (lines: string[]) =>
  Logger.make(({ message, cause }) => {
    lines.push(
      [
        String(message),
        ...(cause.reasons.length === 0 ? [] : [Cause.pretty(cause)]),
      ].join("\n")
    );
  });

export const errorOf = (report: Report) => [report.status, report.error?._tag];

export const portOf = (report: Report) => report.outcome.endpoint?.port;

export const locked = new Internal({
  message: "smolvm machine status broken failed: database is locked",
});
