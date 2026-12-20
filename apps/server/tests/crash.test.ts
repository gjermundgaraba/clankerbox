import path from "node:path";

import type { Report } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  Client,
  GuestUnavailable,
  Internal,
  retryable,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  http,
  sendTerminal,
  followTerminal,
  runTerminal,
} from "@gjermundgaraba/clankerbox-sdk/node";
import { prepareTerminal } from "@gjermundgaraba/clankerbox-sdk/terminal-hold";
import { read, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { callerToken } from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import { DateTime, Duration, Effect, Latch, Option, Schedule } from "effect";
import { HttpClient, HttpClientError } from "effect/http";
import { expect, vi } from "vite-plus/test";

import { update } from "../src/composition/membership.ts";
import { machineChart } from "../src/machine-chart.ts";
import { freshBoot } from "./chart-rows.ts";
import { doubled, expanded } from "./resources.ts";
import {
  applying,
  withClient,
  at,
  awaitFile,
  callsTo,
  clientOf,
  createHooked,
  eventually,
  leaveHook,
  marker,
  pause,
  request,
  seed,
  sessionAt,
  restartedHost,
  running,
  verifierOf,
  web,
} from "./support.ts";
import type { Started } from "./support.ts";

const killedPlane = (options?: Parameters<typeof running>[0]) =>
  Effect.gen(function* () {
    const first = yield* running(options);
    const client = yield* clientOf(first.url);
    const asking = yield* clientOf(first.url, { noWait: true });
    const { fake } = first.hosts[0]!;
    yield* seed(client);
    fake.calls.length = 0;

    const restart = Effect.gen(function* () {
      yield* first.crash;

      const second = yield* first.start();

      return {
        ...second,
        client: yield* clientOf(second.url),
        rests: (name: string) =>
          eventually(second.store.findMachine(name), (found) =>
            Option.exists(
              found,
              (row) => machineChart.phaseOf(row.state) === "settled"
            )
          ),
        gone: (name: string) =>
          eventually(second.store.findMachine(name), Option.isNone),
      };
    });

    return { first, client, asking, fake, restart };
  });

const counted = (calls: readonly string[], call: string) =>
  calls.filter((seen) => seen === call).length;

const unsent = (
  store: Started["store"],
  boot: string,
  name: string,
  seen: "running" | "unknown"
) =>
  applying(store, name, {
    type: "read",
    seen,
    boot: freshBoot(boot),

    id: `unsent-${name}`,
    at: DateTime.makeUnsafe(0),
    unexpectedState: new Internal({ message: "unexpected state" }),
  });

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "terminal holds beyond one host's session budget still allow input and release after restart",
    () =>
      Effect.gen(function* () {
        const { first, client, restart } = yield* killedPlane();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const terminals = yield* Effect.scoped(
          Effect.gen(function* () {
            const link = yield* sessionAt(first.url, id);

            return yield* Effect.forEach(
              Array.from({ length: 17 }),
              () =>
                runTerminal(link, {
                  argv: ["sh", "-c", "read done; exit 19"],
                  keepAwake: true,
                }),
              { concurrency: 4 }
            );
          })
        );

        const held = yield* first.store.commandHolds("", 20);
        expect(held).toHaveLength(terminals.length);
        const last = held.at(-1)!.session;

        const second = yield* restart;
        const link = yield* sessionAt(second.url, id);

        const left = (count: number) =>
          Effect.repeat(second.store.commandHolds("", 20), {
            until: (page) => page.length === count,
            schedule: Schedule.spaced(100),
          });

        yield* sendTerminal(link, { id: last }, Buffer.from("end\n"));
        const live = yield* left(held.length - 1);
        expect(live.some((row) => row.session === last)).toBe(false);

        for (const terminal of terminals) {
          if (terminal.id !== last) {
            yield* sendTerminal(link, terminal, Buffer.from("end\n"));
          }
        }

        yield* left(0);
        yield* second.client.stopMachine({ id });
      }),
    75_000
  );

  it.effect(
    "a committed launcher dies on disconnect without running and a dispatched command protects the machine across restart",
    () =>
      Effect.gen(function* () {
        const { first, client, restart } = yield* killedPlane();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const { holdId } = yield* client.holdMachine({ id });

        const original = yield* sessionAt(first.url, id);

        const { session, uid } = yield* prepareTerminal(original, {
          argv: ["echo", "never"],
        });

        const promote = client.promoteTerminalHold({
          id,
          holdId,
          session,
          uid,
        });

        yield* promote;
        expect(yield* Effect.flip(promote)).toMatchObject({
          _tag: "HoldLost",
        });
        yield* client.releaseHold({ id, holdId });
        expect(yield* Effect.flip(client.stopMachine({ id }))).toMatchObject({
          _tag: "Held",
        });

        const terminal = yield* Effect.scoped(
          Effect.flatMap(sessionAt(first.url, id), (connection) =>
            runTerminal(connection, {
              argv: ["sh", "-ec", 'echo "$$"; read done; exit 16'],
              keepAwake: true,
            })
          )
        );

        expect(yield* first.store.commandHolds("", 3)).toHaveLength(2);
        const second = yield* restart;
        const link = yield* sessionAt(second.url, id);

        const result = yield* followTerminal(
          link,
          { id: session },
          {
            after: 0,
            timeoutMs: 5000,
          }
        );

        expect(result.data).toHaveLength(0);
        expect(result.exit).toBeDefined();

        const [held] = yield* eventually(
          second.store.commandHolds("", 2),
          (page) => page.length === 1
        );

        expect(held?.session).toBe(terminal.id);

        const live = yield* eventually(
          followTerminal(link, terminal, { after: 0 }),
          ({ data }) => data.length > 0
        );

        expect(Buffer.from(live.data).toString().trim()).toBe(
          String(held?.pid)
        );
        expect(
          yield* Effect.flip(second.client.stopMachine({ id }))
        ).toMatchObject({ _tag: "Held" });
        yield* sendTerminal(link, terminal, Buffer.from("end\n"));
        yield* eventually(
          second.store.commandHolds("", 1),
          (page) => page.length === 0
        );
        expect(
          (yield* followTerminal(link, terminal, { after: 0, timeoutMs: 5000 }))
            .exit
        ).toStrictEqual({ code: 16 });
        yield* second.client.stopMachine({ id });
      })
  );

  it.effect(
    "restart preserves guest refusals on start and build receipts without private builder details",
    () =>
      Effect.gen(function* () {
        const { first, client, restart } = yield* killedPlane();
        const { operations } = first.hosts[0]!;
        const { machine } = yield* client.createMachine(request);
        yield* client.stopMachine({ id: machine.id });
        const wait = vi.spyOn(operations, "wait");

        const refuse = (
          error: GuestUnavailable,
          outcome: Report["outcome"] = {}
        ) =>
          wait.mockImplementationOnce((id) =>
            Effect.succeed({
              id,
              boot: operations.boot,
              status: "failed",
              outcome,
              error,
            })
          );

        refuse(
          new GuestUnavailable({
            reason: "version",
            message: "raw guest output",
          })
        );

        const start = yield* Effect.flip(
          client.startMachine({ id: machine.id, requestId: "start" })
        );

        expect(retryable(start)).toBe(false);
        refuse(
          new GuestUnavailable({ reason: "identity", id: "private-builder" }),
          { buildStep: "build" }
        );
        yield* Effect.flip(
          client.createSnapshot({
            ...web,
            requestId: "build",
            build: { script: "exit 0" },
          })
        );

        const { client: back } = yield* restart;
        const command = yield* back.lookupRequest({ requestId: "start" });
        const build = yield* back.lookupRequest({ requestId: "build" });

        expect(command).toMatchObject({
          status: "failed",
          command: "start",
          error: new GuestUnavailable({ reason: "version" }),
        });
        expect(build).toMatchObject({ status: "failed", step: "build" });
        expect("error" in build && build.error).toStrictEqual(
          new GuestUnavailable({ reason: "identity" })
        );
      })
  );

  it.effect(
    "a restart mid-make keeps the selected initializer but not its inputs, even on replay",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake, restart, first } = yield* killedPlane();
        const file = path.join(first.dir, "initialized");
        const requestId = "make";
        const hooks = "web";

        const input = {
          ...request,
          requestId,
          hooks,
          env: { CBX_PASS: "lost" },
        };

        expect(yield* Effect.flip(client.createMachine(input))).toMatchObject({
          _tag: "NotFound",
          id: hooks,
        });
        expect(
          yield* Effect.flip(client.lookupRequest({ requestId }))
        ).toMatchObject({
          _tag: "NotFound",
        });

        const edit = {
          name: hooks,
          requestId: "first",
          initialize: marker(file, "selected"),
        } as const;

        yield* client.saveHooks(edit);
        expect(
          yield* Effect.flip(
            client.createMachine({ ...input, requestId: edit.requestId })
          )
        ).toMatchObject({ _tag: "Conflict" });

        const copying = fake.holdNext("create");
        const pending = yield* asking.createMachine(input);
        const dev = pending.machine.id;
        yield* copying.entered;
        yield* client.saveHooks({ name: hooks });
        expect(yield* asking.createMachine(input)).toStrictEqual(pending);
        const { client: back, rests, url } = yield* restart;
        const replay = yield* clientOf(url, { noWait: true });
        expect((yield* replay.createMachine(input)).id).toBe(pending.id);
        expect(
          yield* Effect.flip(replay.createMachine({ ...input, env: {} }))
        ).toMatchObject({ _tag: "Conflict" });
        yield* copying.release;
        yield* rests(dev);

        const result = yield* back.lookupRequest({ requestId });
        expect(result).toMatchObject({
          id: pending.id,
          status: "succeeded",
          machine: {
            id: dev,
            state: "running",
            hooks,
            startup: {
              _tag: "notReady",
              hook: "initialize",
              reason: { _tag: "inputsLost" },
            },
          },
        });
        yield* back.retryMachine({ id: dev, env: { CBX_PASS: "fresh" } });
        expect(yield* read(file)).toBe("selected:fresh\n");
        expect(
          yield* back.lookupRequest({ requestId: edit.requestId })
        ).toStrictEqual({ savedHooks: hooks });
        expect(yield* back.saveHooks(edit)).toStrictEqual({
          savedHooks: hooks,
        });
        expect(yield* back.getHooks({ id: hooks })).toStrictEqual({
          name: hooks,
        });

        yield* back.deleteSnapshot({ id: request.snapshot });
        yield* back.deleteMachine({ id: dev });
        expect(yield* back.createMachine(input)).toStrictEqual(result);
        expect(
          yield* Effect.flip(back.createMachine({ ...input, ...doubled }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(
          yield* Effect.flip(back.createMachine({ ...request, requestId }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(
          yield* Effect.flip(back.createSnapshot({ ...web, requestId }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(
          yield* Effect.flip(back.saveHooks({ name: hooks, requestId }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(counted(fake.calls, `create ${dev}`)).toBe(1);
      })
  );

  for (const [hook, trace] of [
    ["initialize", "initialize:first\ninitialize:\nstart:\nready:\n"],
    ["start", "initialize:first\nstart:first\nstart:\nready:\n"],
    ["ready", "initialize:first\nstart:first\nready:first\nready:\n"],
  ] as const) {
    it.effect(
      `loss before the ${hook} checkpoint blocks that command; loss after it resumes past it`,
      () =>
        Effect.gen(function* () {
          const { first, asking, client, fake, restart } = yield* killedPlane({
            recheck: Duration.millis(200),
          });

          const [host] = first.hosts;
          const file = path.join(first.dir, "runs");

          const command = (name: string) =>
            marker(
              file,
              name,
              name === hook
                ? ': >"$1.wait-$CBX_PASS"; while [ ! -e "$1.go-$CBX_PASS" ]; do sleep 0.05; done'
                : ":"
            );

          yield* client.saveHooks({
            name: "web",
            initialize: command("initialize"),
            start: command("start"),
            ready: command("ready"),
          });

          const create = yield* asking.createMachine({
            ...request,
            hooks: "web",
            env: { CBX_PASS: "first" },
          });

          const { id } = create.machine;
          yield* awaitFile(`${file}.wait-first`);

          const op = Option.getOrThrow(
            yield* first.store.operationOn("machine", id)
          );

          yield* first.crash;
          yield* write(`${file}.go-first`, "");
          expect((yield* host!.operations.wait(op.id)).status).toBe("done");
          const nextHost = yield* restartedHost(host!);

          const second = yield* restart;
          expect(
            yield* second.client.followOperation({ id: create.id })
          ).toMatchObject({
            status: "succeeded",
            machine: {
              startup: {
                _tag: "notReady",
                hook,
                reason: { _tag: "unconfirmed" },
              },
            },
          });
          const back = yield* clientOf(second.url, { noWait: true });
          const retry = yield* back.retryMachine({ id, env: {} });
          yield* awaitFile(`${file}.wait-`);
          expect(yield* Effect.flip(back.retryMachine({ id }))).toMatchObject({
            _tag: "Busy",
            operationId: retry.id,
          });
          const reading = fake.holdNextObserve([id]);
          yield* write(`${file}.go-`, "");
          yield* reading.entered;
          yield* second.crash;
          yield* reading.release;
          yield* restartedHost(nextHost);

          const third = yield* restart;
          expect(
            yield* third.client.followOperation({ id: retry.id })
          ).toMatchObject({
            machine: { startup: { _tag: "ready" } },
          });
          expect(yield* read(file)).toBe(trace);
        })
    );
  }

  it.effect(
    "an identical retry failure consumes permission before observation; replay recovers the frozen result",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake, first, restart } = yield* killedPlane({
          recheck: Duration.millis(200),
        });

        const file = path.join(first.dir, "runs");

        const id = yield* createHooked(client, {
          name: "web",
          ready: marker(file, "ready", '[ "$CBX_PASS" = fixed ] || exit 23'),
        });

        const input = { id, requestId: "again", env: { CBX_PASS: "accepted" } };
        const checking = fake.holdNext("exec");
        const retry = yield* asking.retryMachine(input);
        yield* checking.entered;
        const second = yield* restart;
        const observing = fake.holdNextObserve([id]);
        yield* checking.release;
        yield* observing.entered;
        yield* second.crash;
        yield* observing.release;
        const { client: back } = yield* restart;
        const result = yield* back.followOperation({ id: retry.id });
        expect(result).toMatchObject({
          command: "retry",
          status: "succeeded",
          machine: {
            startup: {
              _tag: "notReady",
              hook: "ready",
              reason: { _tag: "exit", status: 23 },
            },
          },
        });

        const fixed = yield* back.retryMachine({
          id,
          env: { CBX_PASS: "fixed" },
        });

        expect(fixed.machine.startup).toStrictEqual({ _tag: "ready" });
        expect(yield* back.retryMachine(input)).toStrictEqual(result);
        expect(yield* read(file)).toBe("ready:\nready:accepted\nready:fixed\n");
      })
  );

  it.effect(
    "a control plane killed after a make's running report holds the make's handle in its row at restart, and finishes on that machine",
    () =>
      Effect.gen(function* () {
        const { asking, fake, restart, first } = yield* killedPlane();

        const preparing = fake.holdNext("exec");

        const {
          machine: { id: copy },
        } = yield* asking.createMachine(request);

        yield* preparing.entered;

        const told = yield* first.store.findMachine(copy).pipe(
          Effect.repeat({
            until: Option.exists(({ handle }) => handle !== undefined),
            schedule: Schedule.spaced(Duration.millis(100)).pipe(
              Schedule.upTo({ duration: Duration.seconds(10) })
            ),
          })
        );

        const second = yield* restart;
        const held = yield* second.store.findMachine(copy);

        yield* preparing.release;

        const rested = yield* second.rests(copy);

        expect(Option.map(held, ({ handle }) => handle)).toStrictEqual(
          Option.some(fake.machines.get(copy)?.handle)
        );
        expect(Option.map(rested, ({ handle }) => handle)).toStrictEqual(
          Option.map(told, ({ handle }) => handle)
        );
        expect(counted(fake.calls, `create ${copy}`)).toBe(1);
      })
  );

  it.effect(
    "restoring a revoked host recovers its builder and cleans up without a second make on either host",
    () =>
      Effect.gen(function* () {
        const { client, hosts, host, registry, store, stateDir, url } =
          yield* withClient({
            hosts: [{ id: "a" }, { id: "b" }],
          });

        const asking = yield* clientOf(url, { noWait: true });
        const creating = host.fake.holdNext("create");
        const { id } = yield* asking.createSnapshot(web);
        yield* creating.entered;

        const [builder] = yield* store.machines;
        const step = store.operationOn("machine", builder!.name);
        const original = Option.getOrThrow(yield* step);
        yield* update(stateDir, { action: "revoke", id: host.id });
        yield* eventually(client.listHosts(), (members) =>
          members.some(
            (row) => row.id === host.id && row.state === "unreachable"
          )
        );

        yield* creating.release;
        expect(yield* host.operations.wait(original.id)).toMatchObject({
          boot: original.boot,
          status: "done",
        });
        expect(Option.getOrThrow(yield* step)).toStrictEqual(original);
        expect(yield* client.getOperation({ id })).toMatchObject({
          status: "building",
        });

        yield* update(stateDir, {
          action: "restore",
          id: host.id,
          verifier: verifierOf(host.token),
        });
        expect(yield* client.followOperation({ id })).toMatchObject({
          id,
          status: "published",
        });
        expect((yield* registry.read(host.id)).boot).toBe(original.boot);
        expect(
          hosts.flatMap((member) => callsTo(member, "create"))
        ).toStrictEqual([`create ${builder!.name}`]);
        yield* eventually(store.machines, (rows) => rows.length === 0);
        expect(host.fake.machines.size).toBe(0);
        expect((yield* host.operations.wait(original.id)).status).toBe(
          "absent"
        );
      })
  );

  it.effect(
    "a control plane killed mid-delete finishes it, deleting once",
    () =>
      Effect.gen(function* () {
        const { client, asking, fake, restart } = yield* killedPlane();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        const { holdId } = yield* client.holdMachine({ id: dev });
        const deleting = fake.holdNext("delete");

        expect(
          yield* Effect.flip(asking.deleteMachine({ id: dev }))
        ).toMatchObject({
          _tag: "Held",
          action: "deleteMachine",
        });
        const requestId = "erase";
        const erase = { id: dev, requestId, force: true };
        const deletingOp = yield* asking.deleteMachine(erase);
        yield* deleting.entered;
        expect(
          yield* Effect.flip(client.renewHold({ id: dev, holdId }))
        ).toMatchObject({ _tag: "HoldLost" });
        expect(
          yield* Effect.flip(asking.startMachine({ id: dev }))
        ).toMatchObject({ _tag: "Busy" });

        const second = yield* restart;

        yield* deleting.release;
        yield* second.gone(dev);
        const result = yield* second.client.lookupRequest({ requestId });
        expect(result).toMatchObject({
          command: "delete",
          status: "succeeded",
          machine: { id: dev, state: "missing" },
        });
        expect(deletingOp).toMatchObject({ id: "id" in result && result.id });
        expect(yield* second.client.deleteMachine(erase)).toStrictEqual(result);

        expect(fake.calls).toStrictEqual([`delete ${dev}`]);
        expect(fake.machines.size).toBe(0);
      })
  );

  it.effect(
    "after a restart, two lost stop replies resolve to a refusal and an accepted operation",
    () =>
      Effect.gen(function* () {
        const { first, client, restart } = yield* killedPlane({
          recheck: Duration.millis(500),
        });

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        const { holdId } = yield* client.holdMachine({ id });

        const transport = yield* HttpClient.HttpClient.pipe(
          Effect.provide(http)
        );

        const cut = yield* Client.make({
          url: first.url,
          token: callerToken,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.tap(transport, ({ request: sent }) =>
              Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request: sent }),
                })
              )
            )
          )
        );

        const refused = { id, requestId: "pause" };
        const accepted = { id, requestId: "forced", force: true };

        for (const input of [refused, accepted]) {
          const lost = yield* Effect.flip(cut.stopMachine(input));
          expect(lost).toMatchObject({
            id,
            requestId: input.requestId,
            _tag: "Unavailable",
            action: "stopMachine",
            readOnly: false,
          });
          expect(lost.operationId).toBeUndefined();
        }

        const { client: back } = yield* restart;

        const lookup = yield* back.lookupRequest({
          requestId: accepted.requestId,
        });

        if (!("id" in lookup)) {
          return yield* Effect.die("no accepted operation");
        }

        const completed = yield* back.followOperation({ id: lookup.id });
        expect(completed).toMatchObject({
          command: "stop",
          machine: { state: "stopped" },
        });
        yield* back.startMachine({ id });
        const { requestId } = refused;
        expect(
          yield* Effect.flip(back.stopMachine({ ...refused, force: true }))
        ).toMatchObject({ _tag: "Conflict" });
        expect(
          yield* Effect.flip(back.saveHooks({ name: "new", requestId }))
        ).toMatchObject({ _tag: "Conflict" });

        const held = yield* Effect.flip(
          back.stopMachine({ ...refused, force: false })
        );

        expect(held).toMatchObject({
          ...refused,
          _tag: "Held",
          action: "stopMachine",
          next: "releaseOrForce",
        });
        expect(held.operationId).toBeUndefined();
        expect(held.message).not.toContain(holdId);
        expect(yield* back.lookupRequest({ requestId })).toStrictEqual({
          refused: held,
        });
        expect((yield* back.getMachine({ id })).state).toBe("running");
      })
  );

  it.effect("restart keeps the accepted start and the refused stop", () =>
    Effect.gen(function* () {
      const { client, asking, fake, restart } = yield* killedPlane();

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      yield* client.stopMachine({ id: dev });

      const booting = fake.holdNext("admit");

      const op = yield* asking.startMachine({ id: dev });
      yield* booting.entered;
      const stop = { id: dev, requestId: "rival" };
      const busy = yield* Effect.flip(asking.stopMachine(stop));
      expect(busy).toMatchObject({ _tag: "Busy", operationId: op.id });

      const second = yield* restart;

      yield* booting.release;
      yield* second.rests(dev);

      expect(yield* Effect.flip(second.client.stopMachine(stop))).toStrictEqual(
        busy
      );
      expect(
        yield* second.client.lookupRequest({ requestId: stop.requestId })
      ).toStrictEqual({ refused: busy });
      expect(at(yield* second.client.getMachine({ id: dev }))).toStrictEqual([
        "running",
        "running",
        "settled",
      ]);
    })
  );

  it.effect(
    "a control plane killed mid-preparation finishes it, and the machine is made",
    () =>
      Effect.gen(function* () {
        const { asking, fake, restart } = yield* killedPlane();
        const preparing = fake.holdNext("exec");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* preparing.entered;

        const second = yield* restart;

        yield* preparing.release;

        const found = Option.getOrThrow(yield* second.rests(dev));

        expect([
          machineChart.stageOf(found.state),
          found.prepared,
        ]).toStrictEqual(["made", true]);
      })
  );

  it.effect(
    "a control plane that restarts leaves its running machines alone",
    () =>
      Effect.gen(function* () {
        const { client, fake, restart } = yield* killedPlane();

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        const {
          machine: { id: other },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: other });
        fake.calls.length = 0;

        const first = yield* client.holdMachine({ id: dev });
        const { holdId } = yield* client.holdMachine({ id: dev });

        const second = yield* restart;

        const release = second.client.releaseHold({
          id: dev,
          holdId: first.holdId,
        });

        yield* release;
        yield* release;
        expect(
          yield* Effect.flip(
            second.client.renewHold({ id: dev, holdId: first.holdId })
          )
        ).toMatchObject({ _tag: "HoldLost" });
        expect(
          yield* Effect.flip(second.client.startMachine({ id: other, holdId }))
        ).toMatchObject({ _tag: "HoldLost" });
        yield* second.client.releaseHold({ id: other, holdId });
        expect(
          yield* second.client.renewHold({ id: dev, holdId })
        ).toStrictEqual({ lifetimeSeconds: 180 });

        yield* second.rests(dev);
        yield* second.rests(other);
        yield* pause;

        expect(fake.calls).toStrictEqual([]);
        expect(
          (yield* second.client.listMachines()).map(({ id, state }) => [
            id,
            state,
          ])
        ).toStrictEqual([
          [dev, "running"],
          [other, "stopped"],
        ]);
      })
  );

  it.effect(
    "an unsent stop survives a restart, but replay cannot restore its private environment",
    () =>
      Effect.gen(function* () {
        const { client, asking, first, fake, restart } = yield* killedPlane();

        const host = first.hosts[0]!;
        const file = path.join(first.dir, "leave");

        const id = yield* createHooked(client, {
          name: "web",
          beforeStop: leaveHook(file, "stop"),
        });

        const gate = yield* Latch.make();
        const { wait } = host.operations;
        vi.spyOn(host.operations, "wait").mockImplementation((op) =>
          Effect.andThen(gate.await, wait(op))
        );
        const input = { id, requestId: "stop", env: { CBX_LEAVE: "private" } };
        const pending = yield* asking.stopMachine(input);
        yield* eventually(
          first.store.operationOn("machine", id),
          Option.isSome
        );

        const second = yield* restart;
        const back = yield* clientOf(second.url, { noWait: true });
        expect(yield* back.stopMachine(input)).toMatchObject({
          id: pending.id,
        });
        yield* gate.open;

        yield* second.rests(id);
        expect(yield* read(file)).toBe("stop:\n");
        expect(fake.machines.get(id)?.state).toBe("stopped");
      })
  );

  it.effect(
    "a resize recorded but never sent when the control plane died runs without restarting a VM that has since stopped",
    () =>
      Effect.gen(function* () {
        const { client, first, fake, restart } = yield* killedPlane();
        const [host] = first.hosts;

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        yield* applying(first.store, dev, {
          type: "resize",
          sizes: doubled,
        });
        yield* unsent(first.store, host!.operations.boot, dev, "running");
        fake.machines.get(dev)!.state = "stopped";
        const second = yield* restart;
        const rest = Option.getOrThrow(yield* second.rests(dev));

        expect(fake.machines.get(dev)?.state).toBe("stopped");
        expect([rest.cpu, rest.diskGiB, rest.resize]).toStrictEqual([
          doubled.cpu,
          doubled.diskGiB,
          undefined,
        ]);
        expect(
          fake.calls.filter((call) => call === `resize ${dev}`)
        ).toHaveLength(1);
      })
  );

  it.effect(
    "after a lost resize the new allocation is recovered and a restricted VM is stopped again",
    () =>
      Effect.gen(function* () {
        const { asking, client, fake, first } = yield* killedPlane();

        const {
          machine: { id },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id });
        const resizing = fake.holdNext("resize");
        const operation = yield* asking.resizeMachine({ id, ...doubled });
        yield* resizing.entered;

        const measured = {
          ...doubled,
          restriction: new Internal({ message: "guest restricted" }),
        };

        fake.resizedTo(id, measured);
        fake.machines.get(id)!.state = "restricted";
        yield* restartedHost(first.hosts[0]!);

        const done = yield* eventually(
          client.getOperation({ id: operation.id }),
          ({ status }) => status !== "pending"
        );

        expect(done).toMatchObject({
          status: "succeeded",
          machine: { ...doubled, state: "stopped" },
        });
        expect(fake.machines.get(id)?.state).toBe("stopped");
        expect(counted(fake.calls, `start ${id}`)).toBe(0);
      })
  );

  it.effect("a competing resize is not owed after a host restart", () =>
    Effect.gen(function* () {
      const served = yield* running();
      const asking = yield* clientOf(served.url, { noWait: true });
      const client = yield* clientOf(served.url);
      const [host] = served.hosts;
      yield* seed(client);

      const {
        machine: { id: dev },
      } = yield* client.createMachine(request);

      yield* client.stopMachine({ id: dev });

      const resizing = host!.fake.holdNext("resize");

      const op = yield* asking.resizeMachine({ id: dev, ...doubled });
      yield* resizing.entered;
      expect(
        yield* Effect.flip(asking.resizeMachine({ id: dev, ...expanded }))
      ).toMatchObject({ _tag: "Busy", operationId: op.id });
      yield* restartedHost(host!);

      const done = yield* eventually(
        client.getOperation({ id: op.id }),
        ({ status }) => status !== "pending"
      );

      expect(done).toMatchObject({
        status: "failed",
        machine: { cpu: 2, memoryMiB: 4096 },
      });

      const { machine: rest } = yield* client.resizeMachine({
        id: dev,
        ...expanded,
      });

      expect([rest.cpu, rest.memoryMiB]).toStrictEqual([8, 16_384]);
    })
  );

  it.effect(
    "a save reserved before a control plane crash reaches the same host boot exactly once",
    () =>
      Effect.gen(function* () {
        const first = yield* running({ recheck: Duration.millis(200) });
        const host = first.hosts[0]!;
        const asking = yield* clientOf(first.url, { noWait: true });
        const { wait } = host.operations;

        const reserved = Effect.map(first.store.copies, (rows) =>
          rows.some(({ state }) => state === "publishing.sent")
        );

        const pending = vi
          .spyOn(host.operations, "wait")
          .mockImplementation((id) =>
            Effect.flatMap(Effect.orDie(reserved), (saving) =>
              saving ? Effect.never : wait(id)
            )
          );

        const { id } = yield* asking.createSnapshot(web);
        yield* eventually(reserved, Boolean);
        expect(callsTo(host, "publish")).toStrictEqual([]);
        yield* first.crash;
        pending.mockRestore();
        const saving = host.fake.holdNext("publish");
        const second = yield* first.start();
        yield* saving.entered;
        vi.spyOn(second.store, "advanceSnapshot").mockReturnValue(Effect.never);
        yield* saving.release;
        yield* eventually(second.store.findSnapshotOperation(id), (op) =>
          Option.exists(op, ({ operation }) => operation.step === "publish")
        );
        yield* second.crash;
        yield* host.dispose;
        const third = yield* first.start();
        const client = yield* clientOf(third.url);
        expect(yield* client.followOperation({ id })).toMatchObject({
          status: "published",
          cleanupPending: true,
        });
        yield* third.crash;
        const back = yield* restartedHost(host);
        const fourth = yield* first.start();
        const resumed = yield* clientOf(fourth.url);

        const operation = yield* eventually(
          resumed.getOperation({ id }),
          (op) =>
            op.status !== "building" &&
            "cleanupPending" in op &&
            !op.cleanupPending
        );

        expect(operation.status).toBe("published");
        expect(callsTo(host, "publish")).toHaveLength(1);
        expect(back.fake.machines.size).toBe(0);
        expect(yield* fourth.store.machines).toStrictEqual([]);
        expect(yield* fourth.store.copies).toHaveLength(1);
      })
  );

  it.effect(
    "a completed upload whose report the publisher lost never replaces the name, and only the publisher clears its reservation",
    () =>
      Effect.gen(function* () {
        const { first, asking, fake, restart } = yield* killedPlane({
          hosts: [{ id: "a" }, { id: "b" }],
          runtime: { runtime: { shared: true } },
        });

        const host = first.hosts[0]!;

        const original = Option.getOrThrow(
          yield* first.store.current(web.name)
        );

        const saving = fake.holdNext("upload");
        const { id } = yield* asking.createSnapshot(web);
        yield* saving.entered;

        const output = (yield* first.store.copies).find(
          (row) => row.build === id
        )!;

        expect(output.handle).toStrictEqual({
          _tag: "reserved",
          scope: "test",
          instance: output.instance,
        });

        const operation = Option.getOrThrow(
          yield* first.store.operationOn("copy", output.name)
        );

        yield* first.crash;
        yield* saving.release;
        expect((yield* host.operations.wait(operation.id)).status).toBe("done");
        yield* restartedHost(host);
        const second = yield* restart;
        expect(
          yield* second.client.followOperation({ id }).pipe(Effect.flip)
        ).toMatchObject({ _tag: "Internal" });
        yield* eventually(second.store.copies, (rows) => rows.length === 1);
        expect(
          Option.getOrThrow(yield* second.store.current(web.name)).instance
        ).toBe(original.instance);
        expect(callsTo(host, "upload")).toHaveLength(1);
        expect(callsTo(host, "retire")).toStrictEqual([
          `retire ${output.instance}`,
        ]);
      })
  );

  it.effect(
    "restart can dispatch an unsent builder only when all its inputs are still available",
    () =>
      Effect.gen(function* () {
        const first = yield* running({ recheck: Duration.millis(200) });
        const host = first.hosts[0]!;
        const asking = yield* clientOf(first.url, { noWait: true });

        const blocked = vi
          .spyOn(host.operations, "wait")
          .mockReturnValue(Effect.never);

        const lost = yield* Effect.forEach(
          [
            { name: "install", build: { script: "exit 0" } },
            { name: "finish", beforeSnapshot: { script: "exit 0" } },
            { name: "private", env: { TOKEN: "private" } },
          ],
          (input) => asking.createSnapshot({ ...web, ...input })
        );

        const resumable = yield* asking.createSnapshot({
          ...web,
          name: "plain",
        });

        yield* first.crash;
        blocked.mockRestore();
        expect(callsTo(host, "create")).toStrictEqual([]);
        const second = yield* first.start();
        const client = yield* clientOf(second.url);

        for (const { id, status } of [
          ...lost.map((op) => ({ id: op.id, status: "failed" })),
          { id: resumable.id, status: "published" },
        ]) {
          const done = yield* eventually(
            client.getOperation({ id }),
            (op) =>
              op.status !== "building" &&
              "cleanupPending" in op &&
              !op.cleanupPending
          );

          expect(done.status).toBe(status);
        }

        expect(callsTo(host, "create")).toHaveLength(1);
        expect(yield* second.store.machines).toStrictEqual([]);
        expect(
          (yield* client.listSnapshots()).map(({ name }) => name)
        ).toStrictEqual(["plain"]);
      })
  );

  it.effect(
    "a create pinned before snapshot deletion can still clone its disk after a restart",
    () =>
      Effect.gen(function* () {
        const { client, first, fake, restart } = yield* killedPlane();
        const [host] = first.hosts;

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        fake.calls.length = 0;

        const source = Option.getOrThrow(yield* first.store.findMachine(dev));

        yield* first.store.insertMachine({
          ...source,
          name: "copy",
          instance: "unsent",
          handle: undefined,
          state: "making.due",
          prepared: false,
        });
        yield* unsent(first.store, host!.operations.boot, "copy", "unknown");
        yield* client.deleteSnapshot({ id: request.snapshot });

        const second = yield* restart;

        const copy = yield* eventually(
          second.client.getMachine({ id: "copy" }),
          ({ phase }) => ["settled", "failed"].includes(phase)
        );

        yield* eventually(second.store.copies, (copies) => copies.length === 0);

        expect([...at(copy), copy.error]).toStrictEqual([
          "running",
          "running",
          "settled",
          undefined,
        ]);
        expect(
          fake.calls.filter(
            (call) => call === "create copy" || call.startsWith("deleteCopy ")
          )
        ).toStrictEqual([
          "create copy",
          expect.stringMatching(/^deleteCopy /u),
        ]);
      })
  );

  it.effect(
    "a make its host lost to a restart is undone, its host finding no VM to delete, and its row says why",
    () =>
      Effect.gen(function* () {
        const served = yield* running();
        const asking = yield* clientOf(served.url, { noWait: true });
        const client = yield* clientOf(served.url);
        const [host] = served.hosts;
        yield* seed(client);
        const creating = host!.fake.holdNext("create");

        const {
          machine: { id: dev },
        } = yield* asking.createMachine(request);

        yield* creating.entered;
        yield* restartedHost(host!);

        const failed = yield* eventually(
          client.getMachine({ id: dev }),
          ({ phase, state }) => phase === "failed" && state !== "unknown"
        );

        expect([failed.state, failed.error?._tag]).toStrictEqual([
          "missing",
          "Internal",
        ]);
        expect([
          host!.fake.calls.includes(`delete ${dev}`),
          host!.fake.machines.has(dev),
        ]).toStrictEqual([false, false]);
      })
  );

  it.effect(
    "a stopped read after losing the stop report requires verification on an external restart",
    () =>
      Effect.gen(function* () {
        const { client, url, host, dir } = yield* withClient();
        const asking = yield* clientOf(url, { noWait: true });
        yield* seed(client);
        const file = path.join(dir, "runs");

        const id = yield* createHooked(client, {
          name: "web",
          start: marker(file, "start"),
        });

        const { fake } = host;
        const stopping = fake.holdNext("stop");
        const op = yield* asking.stopMachine({ id });
        yield* stopping.entered;
        const vm = fake.machines.get(id)!;
        vm.state = "stopped";
        yield* restartedHost(host);
        yield* client.followOperation({ id: op.id });
        vm.state = "running";
        fake.calls.length = 0;
        yield* client.startMachine({ id });
        expect(fake.calls).toContain(`exec ${id}`);
        expect(fake.calls).not.toContain(`start ${id}`);
        expect(yield* read(file)).toBe("start:\n");
      })
  );

  it.effect(
    "a lost stop report followed by missing then running retries only the VM stop; a later wake gets its own hook",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ recheck: Duration.millis(100) });
        const asking = yield* clientOf(served.url, { noWait: true });
        const client = yield* clientOf(served.url);
        const host = served.hosts[0]!;
        yield* seed(client);
        const file = path.join(served.dir, "leave");

        const id = yield* createHooked(client, {
          name: "web",
          beforeStop: leaveHook(file, "stop"),
        });

        const vm = host.fake.machines.get(id)!;
        const stopping = host.fake.holdNext("stop");
        const input = { id, requestId: "stop", env: { CBX_LEAVE: "private" } };
        const op = yield* asking.stopMachine(input);
        yield* stopping.entered;

        vm.state = "missing";
        yield* restartedHost(host);

        const failed = yield* eventually(
          client.getOperation({ id: op.id }),
          ({ status }) => status === "failed"
        );

        expect(failed).toMatchObject({ machine: { phase: "lost" } });
        expect(yield* Effect.flip(client.stopMachine(input))).toMatchObject({
          _tag: "Missing",
        });

        const stopped = eventually(
          client.getMachine({ id }),
          ({ state, phase }) => state === "stopped" && phase === "settled"
        );

        vm.state = "running";
        expect(at(yield* stopped)).toStrictEqual([
          "stopped",
          "stopped",
          "settled",
        ]);
        expect(counted(host.fake.calls, `stop ${id}`)).toBe(2);
        expect(yield* read(file)).toBe("stop:env\n");

        vm.state = "running";
        yield* stopped;
        expect(yield* read(file)).toBe("stop:env\nstop:\n");
      })
  );

  it.effect(
    "a control plane that starts while a host is down comes up, and its machines wait for it",
    () =>
      Effect.gen(function* () {
        const { client, first, restart } = yield* killedPlane({
          recheck: Duration.millis(100),
        });

        const [host] = first.hosts;

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* host!.dispose;

        const second = yield* restart;

        const waiting = yield* eventually(
          second.client.getMachine({ id: dev }),
          ({ phase }) => phase === "waiting"
        );

        yield* restartedHost(host!);

        const back = yield* eventually(
          second.client.getMachine({ id: dev }),
          ({ phase, state }) => phase === "settled" && state === "running"
        );

        expect(waiting.state).toBe("unknown");
        expect(at(back)).toStrictEqual(["running", "running", "settled"]);
      })
  );
});
