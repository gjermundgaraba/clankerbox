import path from "node:path";
import { StatementSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { testHost } from "@gjermundgaraba/clankerbox-host/testing";
import { Client, Internal, newRequestId } from "@gjermundgaraba/clankerbox-sdk";
import type { SnapshotRequest } from "@gjermundgaraba/clankerbox-sdk";
import { http } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  exists,
  read,
  readBytes,
  readDirectory,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  callerToken,
  hostToken,
} from "@gjermundgaraba/clankerbox-sdk/testing/tls";
import {
  Duration,
  Deferred,
  Effect,
  Fiber,
  Logger,
  Option,
  References,
  Schedule,
} from "effect";
import { HttpClient } from "effect/http";
import { expect, vi } from "vite-plus/test";

import { doubled, standard } from "./resources.ts";
import {
  callsTo,
  clientOf,
  eventually,
  firstHost,
  plane,
  request,
  restartedHost,
  seed,
  sessionAt,
  started,
  web,
  withClient,
} from "./support.ts";

const parent = { type: "snapshot", name: "web" } as const;
const child: SnapshotRequest = { ...web, name: "child", source: parent };
const named = { id: "web" };

const marked = (marker: string) => ({
  script: `#!/bin/sh\necho ${marker} >>"$CLANKERBOX_ROOT/marker"\n`,
});

const slowScript = (dir: string) => {
  const runs = path.join(dir, "runs");
  const go = path.join(dir, "go");

  const script = [
    "#!/bin/sh",
    `echo run >> "${runs}"`,
    `while [ ! -e "${go}" ]; do sleep 0.05; done`,
  ].join("\n");

  return { runs, go, script };
};

const inScript = (
  readOperation: ReturnType<Client.Interface["lookupRequest"]>,
  step: "build" | "beforeSnapshot"
) =>
  readOperation.pipe(
    Effect.repeat({
      until: (op) => "step" in op && op.step === step,
      schedule: Schedule.spaced("100 millis").pipe(
        Schedule.upTo({ duration: Duration.seconds(12) })
      ),
    })
  );

const cleaned = (client: Client.Interface, id: string) =>
  eventually(
    client.getOperation({ id }),
    (op) =>
      op.status !== "building" && "cleanupPending" in op && !op.cleanupPending
  );

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "two requests race for the last slot, lose a reply and restart mid-build without a second execution",
    () =>
      Effect.gen(function* () {
        const plan = yield* plane({
          runtime: { runtime: { ramBudgetMib: standard.memoryMiB } },
        });

        const host = firstHost(plan);
        const first = yield* plan.start();
        const client = yield* clientOf(first.url, { noWait: true });
        const { runs, go, script } = slowScript(plan.dir);

        const finish = {
          script: `#!/bin/sh\ntest -n "$TOKEN" && echo finish >>"${runs}"\n`,
        };

        const build = {
          ...web,
          requestId: newRequestId(),
          build: { script },
          beforeSnapshot: finish,
          env: { TOKEN: "private", EMPTY: "" },
        };

        const explicit = {
          ...build,
          requestId: newRequestId(),
          build: { script, timeoutSeconds: 600 },
          beforeSnapshot: { ...finish, timeoutSeconds: 600 },
          env: { EMPTY: "", TOKEN: "private" },
        };

        const transport = yield* HttpClient.HttpClient.pipe(
          Effect.provide(http)
        );

        const replied = yield* Deferred.make<undefined>();

        const cut = yield* Client.make({
          url: first.url,
          token: callerToken,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.tap(transport, () =>
              Effect.andThen(Deferred.succeed(replied, undefined), Effect.never)
            )
          )
        );

        const lost = yield* Effect.forkChild(cut.createSnapshot(build));
        const { id } = yield* client.createSnapshot(explicit);
        yield* Deferred.await(replied);

        const receipt = yield* inScript(
          client.lookupRequest({ requestId: build.requestId }),
          "build"
        );

        expect(receipt).toMatchObject({
          id,
          status: "building",
          step: "build",
        });
        yield* Fiber.interrupt(lost);
        yield* first.crash;

        const wrong = yield* testHost({ id: "other" });

        const misplaced = yield* started(
          {
            ...plan.settings,
            hosts: [
              {
                id: host.id,
                url: wrong.url,
                token: hostToken,
                draining: false,
              },
            ],
            callers: undefined,
          },
          0,
          undefined
        );

        yield* Effect.addFinalizer(() => misplaced.crash);
        const checking = yield* clientOf(misplaced.url);
        expect(yield* checking.listHosts()).toMatchObject([
          { id: host.id, state: "incompatible" },
        ]);
        expect(yield* checking.getOperation({ id })).toMatchObject({
          status: "building",
        });
        yield* misplaced.crash;

        const second = yield* plan.start();
        yield* Effect.addFinalizer(() => second.crash);
        const asking = yield* clientOf(second.url, { noWait: true });
        expect(
          (yield* asking.createSnapshot({
            ...build,
            requestId: newRequestId(),
          })).id
        ).toBe(id);

        expect(
          yield* Effect.flip(
            asking.createSnapshot({ ...explicit, requestId: build.requestId })
          )
        ).toMatchObject({ _tag: "Conflict" });

        for (const changed of [
          { build: { script: `${script}\n` } },
          { build: { script, timeoutSeconds: 59 } },
          { beforeSnapshot: marked("changed") },
          { beforeSnapshot: { ...finish, timeoutSeconds: 59 } },
          { env: { ...build.env, TOKEN: "changed" } },
        ]) {
          for (const requestId of [newRequestId(), build.requestId]) {
            expect(
              yield* Effect.flip(
                asking.createSnapshot({ ...build, ...changed, requestId })
              )
            ).toMatchObject({ _tag: "Conflict" });
          }
        }

        yield* write(go, "");
        const result = yield* cleaned(asking, id);
        expect(result.status).toBe("published");

        for (const recipe of [build, explicit]) {
          expect(
            yield* asking.lookupRequest({ requestId: recipe.requestId })
          ).toStrictEqual(result);
          expect(yield* asking.createSnapshot(recipe)).toStrictEqual(result);
        }

        expect(yield* read(runs)).toBe("run\nfinish\n");
        expect(callsTo(host, "create")).toHaveLength(1);
        expect(callsTo(host, "publish")).toHaveLength(1);
        expect(host.fake.machines.size).toBe(0);
        expect(yield* second.store.machines).toStrictEqual([]);
      })
  );

  it.effect(
    "a first build is visible but not clonable; deleting it revokes its save even when the name is reused before the report",
    () =>
      Effect.gen(function* () {
        const { client, url, host, store } = yield* withClient();

        const asking = yield* clientOf(url, { noWait: true });
        const saving = host.fake.holdNext("publish");
        const first = yield* asking.createSnapshot(web);
        yield* saving.entered;
        expect(yield* client.listSnapshots()).toStrictEqual([
          { name: "web", building: first.id },
        ]);
        expect(yield* Effect.flip(client.createMachine(request))).toMatchObject(
          { _tag: "NotBuilt", snapshot: "web" }
        );
        expect(
          (yield* Effect.flip(client.createSnapshot({ ...web, ...doubled })))
            ._tag
        ).toBe("Conflict");
        const [reserved] = yield* store.copies;
        expect(yield* client.deleteSnapshot(named)).toBe("deleted");
        expect(yield* client.listSnapshots()).toStrictEqual([]);
        const next = yield* client.createSnapshot({ ...web, ...doubled });
        yield* saving.release;
        expect((yield* cleaned(client, first.id)).status).toBe("failed");
        expect((yield* cleaned(client, next.id)).status).toBe("published");
        yield* eventually(store.copies, (rows) => rows.length === 1);
        expect(callsTo(host, "deleteCopy")).toStrictEqual([
          `deleteCopy ${reserved?.name}`,
        ]);
        const current = yield* client.getSnapshot(named);
        expect(current.current).toMatchObject({
          ...doubled,
          origin: { type: "base", name: "ubuntu" },
          platform: "linux",
        });
        {
          using reads = vi.spyOn(StatementSync.prototype, "get");
          expect(yield* client.listSnapshots()).toStrictEqual([current]);
          expect(
            reads.mock.results.some(
              (result) =>
                result.type === "return" && result.value?.["build"] === next.id
            )
          ).toBe(false);
        }

        const { machine: smaller } = yield* client.createMachine({
          ...request,
          memoryMiB: doubled.memoryMiB,
        });

        expect(smaller).toMatchObject({ phase: "settled", cpu: request.cpu });

        yield* host.dispose;
        const refused = yield* Effect.flip(client.createMachine(request));
        expect(refused._tag).toBe("Unsizable");
        expect(refused.message).toContain(web.name);
      })
  );

  it.effect(
    "a child gets its own identity and build and stays private even by machine ID",
    () =>
      Effect.gen(function* () {
        const { client, host, dir, store, url } = yield* withClient();
        const runs = path.join(dir, "runs");
        const identity = 'cat "$CLANKERBOX_ROOT/var/lib/clankerbox/machine-id"';
        const build = { script: `#!/bin/sh\n${identity} >>"${runs}"\n` };
        yield* seed(client, { ...web, build });
        const asking = yield* clientOf(url, { noWait: true });
        const saving = host.fake.holdNext("publish");

        const op = yield* asking.createSnapshot({ ...child, build });

        yield* saving.entered;
        const [builder] = yield* store.machines;
        const id = builder!.name;
        expect(builder?.owner).toBe(op.id);
        expect(host.fake.machines.get(id)?.state).toBe("stopped");
        expect(yield* client.listMachines()).toStrictEqual([]);

        for (const error of [
          yield* Effect.flip(client.getMachine({ id })),
          yield* Effect.flip(client.stopMachine({ id })),
          yield* Effect.flip(client.startMachine({ id })),
          yield* Effect.flip(client.retryMachine({ id })),
          yield* Effect.flip(client.resizeMachine({ id, ...doubled })),
          yield* Effect.flip(sessionAt(url, id)),
        ]) {
          expect(error._tag).toBe("NotFound");
        }

        expect(yield* client.deleteMachine({ id })).toBe("absent");
        const removing = host.fake.holdNext("delete");
        yield* saving.release;
        yield* removing.entered;
        expect(yield* client.followOperation({ id: op.id })).toMatchObject({
          status: "published",
          cleanupPending: true,
        });
        yield* removing.release;
        yield* cleaned(client, op.id);
        expect(yield* store.machines).toStrictEqual([]);
        expect(
          (yield* client.getSnapshot({ id: "child" })).current
        ).toMatchObject({ ...standard, platform: "linux", origin: parent });
        const identities = (yield* read(runs)).trim().split("\n");
        expect(identities).toStrictEqual([expect.any(String), id]);
        expect(identities[0]).not.toBe(id);
      })
  );

  it.effect(
    "a clone and child pin their input across replacement; only new requests see the new disk, and deleting the parent affects neither",
    () =>
      Effect.gen(function* () {
        const { client, host, store, url } = yield* withClient();

        const marker = (id: string) => path.join(host.fake.root(id)!, "marker");
        yield* seed(client, { ...web, build: marked("old") });
        const [old] = yield* store.copies;
        const asking = yield* clientOf(url, { noWait: true });
        const saving = host.fake.holdNext("publish");

        const replacement = yield* asking.createSnapshot({
          ...web,
          build: marked("new"),
        });

        yield* saving.entered;
        expect(yield* client.getSnapshot(named)).toMatchObject({
          building: replacement.id,
          current: { ...standard },
        });
        const copying = host.fake.holdNext("create");
        const machine = yield* Effect.forkChild(client.createMachine(request));
        yield* copying.entered;
        const building = host.fake.holdNext("create");
        const recipe = { ...child, requestId: newRequestId() };
        const derived = yield* Effect.forkChild(client.createSnapshot(recipe));
        yield* building.entered;
        yield* saving.release;
        yield* client.followOperation({ id: replacement.id });
        expect((yield* Effect.flip(asking.createSnapshot(child)))._tag).toBe(
          "Conflict"
        );
        expect(
          (yield* Effect.flip(
            client.createMachine({ ...request, snapshot: old!.name })
          ))._tag
        ).toBe("NotBuilt");
        const { machine: latest } = yield* client.createMachine(request);
        expect(yield* read(marker(latest.id))).toBe("new\n");
        yield* building.release;
        const built = yield* Fiber.join(derived);
        yield* cleaned(client, replacement.id);
        yield* cleaned(client, built.id);
        expect(callsTo(host, "deleteCopy")).toStrictEqual([]);
        yield* copying.release;

        const {
          machine: { id },
        } = yield* Fiber.join(machine);

        expect(yield* read(marker(id))).toBe("old\n");
        yield* write(marker(id), "edited");
        yield* eventually(store.copies, (rows) => rows.length === 2);
        expect(callsTo(host, "deleteCopy")).toStrictEqual([
          `deleteCopy ${old?.name}`,
        ]);
        yield* client.deleteSnapshot(named);
        yield* eventually(store.copies, (rows) => rows.length === 1);
        expect((yield* Effect.flip(client.createMachine(request)))._tag).toBe(
          "NotBuilt"
        );

        expect((yield* client.createSnapshot(recipe)).id).toBe(built.id);
        expect(
          (yield* Effect.flip(client.createSnapshot({ ...recipe, cpu: 4 })))
            ._tag
        ).toBe("Conflict");

        const { machine: copy } = yield* client.createMachine({
          ...request,
          snapshot: "child",
        });

        expect(yield* read(marker(copy.id))).toBe("old\n");
        yield* client.stopMachine({ id });
        yield* client.startMachine({ id });
        expect(yield* read(marker(id))).toBe("edited");
      })
  );

  it.effect("a failed create keeps its source pinned until its undo ends", () =>
    Effect.gen(function* () {
      const { client, host, store } = yield* withClient();

      yield* seed(client);
      const [disk] = yield* store.copies;
      host.fake.failNext("exec", new Internal({ message: "agent gone" }));
      const undoing = host.fake.holdNext("delete");

      const failed = yield* Effect.forkChild(
        Effect.flip(client.createMachine(request))
      );

      yield* undoing.entered;
      yield* client.deleteSnapshot(named);
      expect(
        (yield* store.pending("")).map(({ output, retire }) => [
          output?.name,
          retire,
        ])
      ).toStrictEqual([[disk?.name, false]]);
      yield* undoing.release;
      yield* Fiber.join(failed);
      yield* eventually(store.copies, (rows) => rows.length === 0);
      expect(callsTo(host, "deleteCopy")).toStrictEqual([
        `deleteCopy ${disk?.name}`,
      ]);
    })
  );

  it.effect(
    "a lost disk refuses clones by public name, never by internal output ID, until the name is rebuilt",
    () =>
      Effect.gen(function* () {
        const { client, host, store } = yield* withClient();
        yield* seed(client);
        const [disk] = yield* store.copies;

        if (disk?.handle?._tag !== "local") {
          throw new Error("Expected local snapshot");
        }

        yield* host.fake.lose(disk.handle.value);
        const first = yield* Effect.flip(client.createMachine(request));
        const refused = yield* Effect.flip(client.createMachine(request));

        for (const error of [first, refused]) {
          expect(error).toMatchObject({ _tag: "NotBuilt", snapshot: "web" });
        }

        expect(
          JSON.stringify([first, refused, yield* client.listMachines()])
        ).not.toContain(disk.name);
        expect((yield* client.getSnapshot(named)).current).toBeUndefined();
        expect(yield* client.listSnapshots()).toStrictEqual([{ name: "web" }]);
        yield* seed(client);
        yield* eventually(store.copies, (rows) => rows.length === 1);
        expect(callsTo(host, "deleteCopy")).toStrictEqual([
          `deleteCopy ${disk.name}`,
        ]);
        expect((yield* client.createMachine(request)).machine.phase).toBe(
          "settled"
        );
      })
  );

  it.effect(
    "a child build can be joined offline; losing its beforeSnapshot report fails both requests without replay or replacement",
    () =>
      Effect.gen(function* () {
        const plan = yield* plane({ recheck: Duration.millis(100) });
        const host = firstHost(plan);
        const first = yield* plan.start();
        yield* seed(yield* clientOf(first.url), {
          ...web,
          build: marked("old"),
        });
        const asking = yield* clientOf(first.url, { noWait: true });
        const { runs, go, script } = slowScript(plan.dir);

        const recipe = {
          ...web,
          source: parent,
          requestId: newRequestId(),
          beforeSnapshot: { script },
        };

        const { id } = yield* asking.createSnapshot(recipe);
        expect(
          yield* inScript(asking.getOperation({ id }), "beforeSnapshot")
        ).toMatchObject({
          step: "beforeSnapshot",
        });
        const [builder] = yield* first.store.machines;

        const step = Option.getOrThrow(
          yield* first.store.operationOn("machine", builder!.name)
        );

        yield* first.crash;
        yield* write(go, "");
        expect((yield* host.operations.wait(step.id)).status).toBe("done");
        yield* host.dispose;
        const second = yield* plan.start();
        yield* Effect.addFinalizer(() => second.crash);
        const joining = yield* clientOf(second.url, { noWait: true });
        const requestId = newRequestId();
        expect(
          yield* joining.createSnapshot({ ...recipe, requestId })
        ).toMatchObject({ id, status: "building" });
        expect(
          yield* Effect.flip(joining.getOperation({ id, holdSeconds: 1 }))
        ).toMatchObject({ _tag: "Unavailable", readOnly: true });
        yield* restartedHost(host);
        const client = yield* clientOf(second.url);
        const failed = yield* cleaned(client, id);
        expect(yield* client.lookupRequest({ requestId })).toStrictEqual(
          failed
        );
        expect(failed).toMatchObject({
          status: "failed",
          step: "beforeSnapshot",
          error: { _tag: "Internal" },
        });
        expect((yield* Effect.flip(client.createSnapshot(recipe))).id).toBe(id);
        expect(yield* read(runs)).toBe("run\n");
        expect(yield* second.store.machines).toStrictEqual([]);
        expect(host.fake.machines.size).toBe(0);
        const { machine: made } = yield* client.createMachine(request);
        expect(yield* read(path.join(host.fake.root(made.id)!, "marker"))).toBe(
          "old\n"
        );
      })
  );

  it.effect(
    "a lost save report after restart never causes a second save or reclaims the current disk",
    () =>
      Effect.gen(function* () {
        const plan = yield* plane({ recheck: Duration.millis(100) });
        const host = firstHost(plan);
        const first = yield* plan.start();
        yield* seed(yield* clientOf(first.url), {
          ...web,
          build: marked("old"),
        });
        const asking = yield* clientOf(first.url, { noWait: true });
        const saving = host.fake.holdNext("publish");
        host.fake.calls.length = 0;
        const replacement = yield* asking.createSnapshot(web);
        yield* saving.entered;

        const reserved = (yield* first.store.copies).find(
          (row) => row.build === replacement.id
        )!;

        const step = Option.getOrThrow(
          yield* first.store.operationOn("copy", reserved.name)
        );

        yield* first.crash;
        yield* saving.release;
        expect((yield* host.operations.wait(step.id)).status).toBe("done");
        yield* restartedHost(host);
        const second = yield* plan.start();
        yield* Effect.addFinalizer(() => second.crash);
        const client = yield* clientOf(second.url);
        const failed = yield* cleaned(client, replacement.id);
        expect(failed).toMatchObject({ status: "failed", step: "save" });
        expect(JSON.stringify(failed)).not.toContain(reserved.name);
        yield* eventually(second.store.copies, (rows) => rows.length === 1);
        expect(callsTo(host, "publish")).toHaveLength(1);
        expect(callsTo(host, "deleteCopy")).toStrictEqual([
          `deleteCopy ${reserved.name}`,
        ]);
        expect(yield* second.store.machines).toStrictEqual([]);
        const { machine: made } = yield* client.createMachine(request);
        expect(yield* read(path.join(host.fake.root(made.id)!, "marker"))).toBe(
          "old\n"
        );
      })
  );

  it.effect(
    "failed builds preserve the old disk and keep private inputs, output and provider errors out of logs, replies and storage",
    () =>
      Effect.gen(function* () {
        const logged: string[] = [];

        const logger = Logger.map(Logger.formatJson, (line) => {
          logged.push(line);
        });

        const { client, host, stateDir, url, dir, store } = yield* withClient({
          logger,
          runtime: { logger },
          recheck: Duration.millis(100),
        }).pipe(Effect.provideService(References.MinimumLogLevel, "All"));

        const secret = "build-secret-6f1c";
        const provider = "provider-secret-18ef";
        const output = "output-secret-932a";
        const credential = "env-secret-ec05";
        const file = path.join(dir, "ran");

        const env = {
          script: credential,
          HOME: "/not-home",
          PATH: "/not-path",
        };

        const script = `#!/bin/sh\nset -eu\nTOKEN=${secret}\ntest -n "$script"\necho "$script"\necho ${output} >&2\n`;
        yield* seed(client, {
          ...web,
          env,
          build: { script: `${script}echo kept >"$CLANKERBOX_ROOT/marker"\n` },
        });
        const asking = yield* clientOf(url, { noWait: true });

        const removing = host.fake.holdNext("delete");

        const failed = yield* asking.createSnapshot({
          ...web,
          env,
          build: { script: `${script}exit 3\n` },
          beforeSnapshot: { script: `#!/bin/sh\necho too-late >"${file}"\n` },
        });

        yield* removing.entered;
        const [builder] = yield* store.machines;
        expect(store.placement(builder!.name)?.builder).toBeUndefined();
        yield* removing.release;

        const error = yield* Effect.flip(
          client.followOperation({ id: failed.id })
        );

        const ended = yield* cleaned(client, failed.id);
        expect(ended).toMatchObject({
          status: "failed",
          step: "build",
          error: {
            _tag: "ScriptFailed",
            script: "build",
            reason: { _tag: "exit", status: 3 },
          },
        });
        expect(yield* exists(file)).toBe(false);

        const slow = yield* asking.createSnapshot({
          ...web,
          env,
          build: { script, timeoutSeconds: 30 },
          beforeSnapshot: {
            script: `${script}exec /bin/sleep 60\n`,
            timeoutSeconds: 1,
          },
        });

        const timeout = yield* cleaned(client, slow.id);
        expect(timeout).toMatchObject({
          status: "failed",
          step: "beforeSnapshot",
          error: {
            _tag: "ScriptFailed",
            script: "beforeSnapshot",
            reason: { _tag: "deadline", timeoutSeconds: 1 },
          },
        });
        host.fake.failNext("exec", new Internal({ message: provider }));
        const interrupted = yield* asking.createSnapshot(web);
        const unconfirmed = yield* cleaned(client, interrupted.id);
        expect(unconfirmed).toMatchObject({
          status: "failed",
          step: "preparation",
          error: { _tag: "GuestUnavailable", reason: "transport" },
        });
        host.fake.failNext("publish", new Internal({ message: provider }));
        const save = yield* Effect.flip(client.createSnapshot(web));
        const hooks = "web";
        yield* client.saveHooks({
          name: hooks,
          ready: {
            argv: [
              "/bin/sh",
              "-ec",
              'echo "$CBX_LEAVE" >&2; exec /bin/sleep 60',
            ],
            timeoutSeconds: 1,
          },
          beforeStop: {
            argv: ["/bin/sh", "-ec", 'echo "$CBX_LEAVE" >&2; exit 1'],
            timeoutSeconds: 5,
          },
        });

        const { machine: made } = yield* client.createMachine({
          ...request,
          hooks,
          env: { CBX_LEAVE: credential },
        });

        expect(made.startup).toStrictEqual({
          _tag: "notReady",
          hook: "ready",
          reason: { _tag: "deadline", timeoutSeconds: 1 },
        });

        expect(yield* read(path.join(host.fake.root(made.id)!, "marker"))).toBe(
          "kept\n"
        );

        const stopped = yield* client.stopMachine({
          id: made.id,
          env: { CBX_LEAVE: credential },
        });

        const files = yield* readDirectory(stateDir);

        const texts = yield* Effect.forEach(files, (fileName) =>
          Effect.map(readBytes(path.join(stateDir, fileName)), (bytes) =>
            new TextDecoder("latin1").decode(bytes)
          )
        );

        expect(texts.join("")).toContain(made.id);
        expect(logged.length).toBeGreaterThan(0);

        const visible = JSON.stringify([
          logged,
          texts,
          error,
          ended,
          timeout,
          made,
          stopped,
          unconfirmed,
          save,
          yield* client.listSnapshots(),
        ]);

        for (const value of [secret, output, provider, credential]) {
          expect(visible).not.toContain(value);
        }
      })
  );
});
