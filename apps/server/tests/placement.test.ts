import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import {
  Capacity,
  Internal,
  Unsizable,
  newRequestId,
  retryable,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import {
  callsTo,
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

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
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
        const { client, hosts } = yield* withClient({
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
        yield* seed(client);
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
