import { createHash } from "node:crypto";
import path from "node:path";

import { HostHttp, HostSession, memberPath } from "@clankerbox/host-contract";
import type {
  MachineRef,
  Operation,
  Report,
  Source,
  Step,
} from "@clankerbox/host-contract";
import { Client, Internal } from "@gjermundgaraba/clankerbox-sdk";
import type { Builder } from "@gjermundgaraba/clankerbox-sdk";
import { exec, http } from "@gjermundgaraba/clankerbox-sdk/node";
import { sessionClient } from "@gjermundgaraba/clankerbox-sdk/session-http";
import { exists, scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { session } from "@gjermundgaraba/clankerbox-sdk/testing/session";
import * as ActionHttp from "@gjermundgaraba/effect-actions/ActionHttp";
import { Cause, Context, Deferred, Effect, Fiber, Layer, Logger } from "effect";

import * as Operations from "../src/operations.ts";
import { Handle, Runtime } from "../src/runtime.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type { FakeRuntime, FakeRuntimeName } from "./fake-runtime.ts";
import { image, pause } from "./support.ts";

export interface RunnerOptions {
  readonly fake?: FakeRuntime;
  readonly as?: FakeRuntimeName;
  readonly ramBudgetMib?: number;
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
      });

    const operations = yield* Layer.build(
      Operations.layer({
        id: faked,
        bases: new Map([["ubuntu", image]]),
      }).pipe(
        Layer.provide(
          options?.runtime === undefined
            ? fake.layer
            : Layer.effect(Runtime, Effect.map(Runtime, options.runtime)).pipe(
                Layer.provide(fake.layer)
              )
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

export const hostClient = Effect.fnUntraced(function* (
  connection: Client.Connection,
  id: string
) {
  const context = yield* Layer.build(http);
  const transport = yield* Effect.provideContext(Client.transport(connection, "host"), context);
  const options = { ...transport, baseUrl: transport.baseUrl + memberPath(id) };
  const { readHost } = yield* Effect.provideContext(ActionHttp.client(HostHttp, options), context);
  const open = yield* Effect.provideContext(sessionClient(options, HostSession), context);

  return { readHost, open };
});

export const runningCommand = Effect.fnUntraced(function* (
  { open }: Effect.Success<ReturnType<typeof hostClient>>,
  machine: MachineRef,
  trap: string
) {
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
    readonly builder?: Builder;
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
  ...(fields?.source === undefined || fields.builder !== undefined
    ? { builder: fields?.builder ?? {} }
    : {}),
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

export const locked = new Internal({
  message: "smolvm machine status broken failed: database is locked",
});
