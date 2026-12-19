import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import {
  Capacity,
  TransferFailed,
  Internal,
  Unsizable,
  newRequestId,
  retryable,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Client } from "@gjermundgaraba/clankerbox-sdk";
import { read } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Duration, Schedule } from "effect";

import {
  callsTo,
  eventually,
  clientOf,
  request,
  restartedHost,
  seed,
  started,
  web,
  withClient,
} from "./support.ts";

const limited = (id: string, limit: number) => ({
  id,
  options: {
    runtime: {
      checkSize: ({ cpu }: { readonly cpu: number }) =>
        cpu > limit
          ? new Unsizable({ message: `at most ${limit} CPUs` })
          : undefined,
    },
  },
});

const progress = (receipt: ReturnType<Client.Interface["lookupRequest"]>) =>
  receipt.pipe(
    Effect.repeat({
      until: (op) => "transfer" in op,
      schedule: Schedule.spaced("100 millis").pipe(
        Schedule.upTo({ duration: Duration.seconds(12) })
      ),
    })
  );

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  const shared = {
    hosts: [{ id: "a" }, { id: "b" }],
    runtime: { runtime: { shared: true } },
  };

  const denied = new TransferFailed({
    reason: "access",
    message: "Access denied",
  });

  it.effect(
    "a shared build serves a child and a pinned create without its publisher, and retires on the other host",
    () =>
      Effect.gen(function* () {
        const { client, host, hosts, store, url } = yield* withClient({
          ...shared,
          draining: ["b"],
        });

        const b = hosts[1]!;
        const asking = yield* clientOf(url, { noWait: true });
        const saving = host.fake.holdNext("upload");
        const build = yield* asking.createSnapshot(web);
        yield* saving.entered;
        expect(
          yield* client.getOperation({ id: build.id }).pipe(progress)
        ).toMatchObject({ transfer: { phase: "upload", done: 1, total: 2 } });
        yield* saving.release;
        yield* eventually(
          client.getOperation({ id: build.id }),
          (op) => op.status === "published" && !op.cleanupPending
        );
        const [source] = yield* store.copies;
        yield* host.dispose;
        b.fake.failNext("probe", denied);
        expect(yield* Effect.flip(client.createMachine(request))).toMatchObject(
          { _tag: "TransferFailed", reason: "access" }
        );

        const recipe = {
          ...web,
          name: "child",
          source: { type: "snapshot", name: "web" },
        } as const;

        b.fake.failNext("upload", denied);
        const refused = yield* Effect.flip(client.createSnapshot(recipe));
        expect(refused).toMatchObject({
          _tag: "TransferFailed",
          reason: "access",
        });
        yield* seed(client, recipe);
        const copying = b.fake.holdNext("download");
        const input = { ...request, requestId: newRequestId() };
        const op = yield* asking.createMachine(input);
        yield* copying.entered;
        yield* client.deleteSnapshot({ id: "web" });
        expect(
          yield* client
            .lookupRequest({ requestId: input.requestId })
            .pipe(progress)
        ).toMatchObject({ transfer: { phase: "download", done: 1, total: 2 } });
        expect((yield* asking.createMachine(input)).id).toBe(op.id);
        expect(
          (yield* store.copies).some(
            (copy) => copy.instance === source!.instance
          )
        ).toBe(true);
        yield* copying.release;
        const done = yield* client.followOperation({ id: op.id });
        expect(done.status).toBe("succeeded");
        expect(done.transfer).toBeUndefined();
        yield* eventually(store.copies, (rows) => rows.length === 1);
        expect(callsTo(b, "retire")).toContain(`retire ${source!.instance}`);
      })
  );

  it.effect(
    "placement probes later hosts only after refusal, keeps its pin after deletion and retries a denied retirement elsewhere",
    () =>
      Effect.gen(function* () {
        const { client, host, hosts, store, url } = yield* withClient({
          ...shared,
          hosts: [...shared.hosts, { id: "c" }],
          recheck: Duration.millis(100),
        });

        yield* seed(client);
        const b = hosts[1]!;
        const silent = b.fake.holdNext("probe", { fails: denied });

        const refusing = host.fake.holdNext("admit", {
          fails: new Capacity({ message: "Full" }),
        });

        const asking = yield* clientOf(url, { noWait: true });

        const pending = yield* asking
          .createMachine(request)
          .pipe(Effect.timeout("5 seconds"));

        yield* refusing.entered;
        host.fake.failNext("retire", denied);
        yield* client.deleteSnapshot({ id: "web" });
        yield* refusing.release;
        yield* silent.entered;
        yield* silent.release;
        const made = yield* client.followOperation({ id: pending.id });
        expect(made.status).toBe("succeeded");
        expect(hosts[2]!.fake.machines.has(pending.machine.id)).toBe(true);
        yield* eventually(store.copies, (rows) => rows.length === 0);
        expect(callsTo(b, "retire")).toHaveLength(1);
      })
  );

  it.effect(
    "a shared create moves on refusal alone; a failed undo ends placement even after cleanup recovers",
    () =>
      Effect.gen(function* () {
        const {
          client,
          host: a,
          hosts,
          store,
          url,
        } = yield* withClient({ ...shared, recheck: Duration.millis(100) });

        const b = hosts[1]!;
        yield* seed(client);
        const asking = yield* clientOf(url, { noWait: true });
        const full = new Capacity({ message: "No room" });
        const stall = a.fake.holdNext("admit", { fails: full });
        const input = { ...request, requestId: newRequestId() };
        const op = yield* asking.createMachine(input);
        yield* stall.entered;
        a.fake.failFind(
          op.machine.id,
          new Internal({ message: "Unavailable" })
        );
        yield* stall.release;

        const failure = yield* Effect.flip(
          client.followOperation({ id: op.id })
        );

        expect(failure).toMatchObject({ _tag: "Capacity", terminal: true });
        a.fake.mendFind(op.machine.id);
        yield* eventually(store.machines, (rows) =>
          rows.some(
            (row) => row.name === op.machine.id && row.state === "undone"
          )
        );
        expect((yield* asking.createMachine(input)).status).toBe("failed");
        expect(b.fake.machines.has(op.machine.id)).toBe(false);
        a.fake.failNext("admit", full);
        b.fake.failNext("probe", denied);
        const fallback = { ...request, requestId: newRequestId() };
        const inaccessible = { _tag: "TransferFailed", reason: "access" };
        expect(
          yield* Effect.flip(client.createMachine(fallback))
        ).toMatchObject(inaccessible);
        expect(yield* asking.createMachine(fallback)).toMatchObject({
          status: "failed",
          error: inaccessible,
        });
        a.fake.failNext("admit", full);
        b.fake.failNext("admit", full);
        expect(yield* Effect.flip(client.createMachine(request))).toMatchObject(
          { _tag: "Capacity", terminal: true }
        );
        a.fake.failNext("download", denied);
        expect(yield* Effect.flip(client.createMachine(request))).toMatchObject(
          { _tag: "TransferFailed", reason: "access" }
        );
        expect(b.fake.machines.size).toBe(0);
        a.fake.failNext(
          "probe",
          new TransferFailed({ reason: "space", message: "Too large" })
        );
        const skipped = yield* client.createMachine(request);
        expect(b.fake.machines.has(skipped.machine.id)).toBe(true);
      })
  );
  it.effect(
    "a base needs a matching host and binding; a silent host may offer it, but a draining one takes no base builds",
    () =>
      Effect.gen(function* () {
        const { client, hosts, store } = yield* withClient({
          hosts: [{ id: "a" }, { id: "b", as: "tart" }, { id: "c" }],
          draining: ["a"],
        });

        const unknown = {
          ...web,
          source: { type: "base", name: "fedora", platform: "linux" },
        } as const;

        expect(
          yield* Effect.flip(client.createSnapshot(unknown))
        ).toMatchObject({ _tag: "NotOffered", base: "fedora" });
        yield* hosts[2]!.dispose;
        const refused = yield* Effect.flip(client.createSnapshot(web));
        expect(refused).toMatchObject({ _tag: "Unavailable", readOnly: true });
        expect(refused.message).toContain("a");
        expect(yield* store.machines).toStrictEqual([]);
        expect(yield* client.listSnapshots()).toStrictEqual([]);
      })
  );

  it.effect(
    "an incompatible host is not a candidate even if it advertises the base",
    () =>
      Effect.gen(function* () {
        const { client } = yield* withClient({
          hosts: [{ id: "mac", as: "tart" }],
        });

        expect(yield* Effect.flip(client.createSnapshot(web))).toMatchObject({
          _tag: "NotOffered",
          base: "ubuntu",
        });
      })
  );

  it.effect(
    "a draining host still serves its snapshots; neither a child nor a machine can move when it fills",
    () =>
      Effect.gen(function* () {
        const initial = yield* withClient({
          hosts: [{ id: "a" }, { id: "b" }],
        });

        const { hosts, settings } = initial;
        const first = hosts[0]!;
        const second = hosts[1]!;
        yield* first.dispose;
        yield* seed(initial.client);
        yield* initial.crash;
        yield* restartedHost(first);

        const drained = yield* started(
          {
            ...settings,
            hosts: settings.hosts.map((member) => ({
              ...member,
              draining: member.id === "b",
            })),
            callers: undefined,
          },
          0,
          undefined
        );

        yield* Effect.addFinalizer(() => drained.crash);
        const client = yield* clientOf(drained.url);
        const { machine: made } = yield* client.createMachine(request);
        expect(second.fake.machines.has(made.id)).toBe(true);
        second.fake.failNext("admit", new Capacity({ message: "no room" }));
        expect((yield* Effect.flip(client.createMachine(request)))._tag).toBe(
          "Capacity"
        );
        second.fake.failNext("admit", new Capacity({ message: "no room" }));

        const recipe = {
          ...web,
          name: "child",
          source: { type: "snapshot", name: web.name },
          requestId: newRequestId(),
        } as const;

        const full = yield* Effect.flip(client.createSnapshot(recipe));
        expect(full._tag).toBe("Capacity");
        expect(retryable(full)).toBe(false);
        expect((yield* Effect.flip(client.createSnapshot(recipe))).id).toBe(
          full.id
        );

        const fresh = yield* client.createSnapshot({
          ...recipe,
          requestId: newRequestId(),
        });

        expect(fresh.status).toBe("published");
        expect(fresh.id).not.toBe(full.id);
        expect(callsTo(first, "create")).toStrictEqual([]);
      })
  );

  it.effect(
    "a base build goes to a host that supports the allocation and is refused before acceptance when none does",
    () =>
      Effect.gen(function* () {
        const { client, url } = yield* withClient({
          hosts: [limited("small", 1), limited("large", 2)],
        });

        yield* seed(client, { ...web, cpu: 2 });

        const asking = yield* clientOf(url, { noWait: true });

        expect(
          (yield* Effect.flip(asking.createSnapshot({ ...web, cpu: 3 })))._tag
        ).toBe("Unsizable");
        expect(
          (yield* Effect.flip(asking.createMachine({ ...request, cpu: 3 })))
            ._tag
        ).toBe("Unsizable");
      })
  );

  it.effect(
    "only definite capacity refusal can move a builder, and only to the same bound base on the same platform",
    () =>
      Effect.gen(function* () {
        const { client, hosts, dir } = yield* withClient({
          hosts: [
            { id: "a" },
            { id: "mac", as: "tart" },
            {
              id: "different",
              options: {
                bases: new Map([
                  ["ubuntu", "registry.example/ubuntu@sha256:11"],
                ]),
              },
            },
            { id: "b" },
          ],
        });

        const a = hosts[0]!;
        const b = hosts[3]!;
        a.fake.failNext("admit", new Capacity({ message: "no room" }));
        const file = path.join(dir, "ran");
        yield* seed(client, {
          ...web,
          beforeSnapshot: {
            script: `#!/bin/sh\ntest -n "$CBX_INPUT" && echo ready >>"${file}"\n`,
          },
          env: { CBX_INPUT: "private" },
        });
        expect(yield* read(file)).toBe("ready\n");
        expect(callsTo(b, "publish")).toHaveLength(1);
        expect(a.fake.machines.size).toBe(0);
        a.fake.failNext("admit", new Capacity({ message: "no room" }));
        b.fake.failNext("admit", new Capacity({ message: "full" }));
        expect((yield* Effect.flip(client.createSnapshot(web)))._tag).toBe(
          "Capacity"
        );
        expect(callsTo(hosts[1]!, "admit")).toStrictEqual([]);
        expect(callsTo(hosts[2]!, "admit")).toStrictEqual([]);
        a.fake.failNext("create", new Internal({ message: "unconfirmed" }));
        yield* Effect.flip(client.createSnapshot(web));
        expect(callsTo(b, "create")).toHaveLength(1);
        yield* seed(client);
        expect(callsTo(a, "publish")).toHaveLength(1);
      })
  );
});
