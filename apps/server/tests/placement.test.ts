import type { HostInfo } from "@clankerbox/host-contract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, layer } from "@effect/vitest";
import { presets } from "@gjermundgaraba/clankerbox-host/testing";
import { traits as boat } from "@gjermundgaraba/clankerbox-host/testing/boat";
import { traits as smolCloud } from "@gjermundgaraba/clankerbox-host/testing/smol-cloud";
import {
  Capacity,
  Internal,
  RuntimeName,
} from "@gjermundgaraba/clankerbox-sdk";
import type { SizeClass } from "@gjermundgaraba/clankerbox-sdk";
import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Effect, Option, Result } from "effect";

import { Incompatible, Unanswered } from "../src/hosts.ts";
import type { Reached } from "../src/hosts.ts";
import { placing } from "../src/placement.ts";
import type { Ask } from "../src/placement.ts";
import { clientOf, request, restartedHost, running } from "./support.ts";

const info = (id: string, bases: readonly string[]): HostInfo => ({
  id,
  traits: presets.smolvm.traits,
  version: "0",
  runtimeVersion: "fake",
  bases,
  boot: "boot",
  joins: false,
});

type Up = Extract<Reached, { readonly problem: undefined }>;

const up = (id: string, bases: readonly string[] = ["ubuntu"]): Up => ({
  member: { id, url: `http://${id}`, draining: false },
  info: info(id, bases),
  problem: undefined,
});

const classed = (id: string, ...sizes: SizeClass[]): Reached => {
  const reached = up(id);

  return {
    ...reached,
    info: { ...reached.info, traits: { ...reached.info.traits, sizes } },
  };
};

const withTraits = (reached: Up, traits: HostInfo["traits"]): Reached => ({
  ...reached,
  info: { ...reached.info, traits },
});

const draining = (id: string): Reached => {
  const reached = up(id);

  return { ...reached, member: { ...reached.member, draining: true } };
};

const silent = (id: string): Reached => ({
  member: { id, url: `http://${id}`, draining: false },
  info: undefined,
  problem: new Unanswered({ host: id, message: "connection refused" }),
});

const incompatible = (id: string): Reached => ({
  member: { id, url: `http://${id}`, draining: false },
  info: undefined,
  problem: new Incompatible({
    host: id,
    message: `host ${id} runs clankerbox 0.39.4`,
  }),
});

const ids = (hosts: readonly HostInfo[]) => hosts.map(({ id }) => id);

const asked: Ask = { size: "small", host: undefined, tailnet: false };

const smolvm = RuntimeName.make("smolvm");

const placed = (
  reached: readonly Reached[],
  base = "ubuntu",
  ask: Ask = asked,
  runtime: RuntimeName = smolvm
) => ids(Result.getOrThrow(placing(reached, base, runtime, ask)));

const refusal = (
  reached: readonly Reached[],
  base: string,
  ask: Ask = asked,
  runtime: RuntimeName = smolvm
) => Result.getOrThrow(Result.flip(placing(reached, base, runtime, ask)));

const hostOf = (
  served: {
    readonly store: Effect.Success<ReturnType<typeof running>>["store"];
  },
  name: string
) =>
  Effect.map(served.store.findMachine(name), (found) =>
    Option.map(found, ({ host }) => host)
  );

const setup = {
  script: `#!/bin/sh\necho set up\n`,
  timeoutSeconds: 30,
};

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  describe("placing", () => {
    it.effect("offers the hosts of a base in config order", () =>
      Effect.sync(() => {
        expect(placed([up("b"), up("a"), up("c"), up("d")])).toStrictEqual([
          "b",
          "a",
          "c",
          "d",
        ]);
      })
    );

    it.effect(
      "skips a draining host, and says so when none other offers the base",
      () =>
        Effect.sync(() => {
          expect(placed([draining("a"), up("b")])).toStrictEqual(["b"]);

          for (const drained of [
            draining("a"),
            { ...silent("a"), member: draining("a").member },
          ]) {
            expect(refusal([drained], "ubuntu")).toMatchObject({
              _tag: "NotOffered",
              message: "no smolvm host offers base ubuntu: a is draining",
            });
          }
        })
    );

    it.effect(
      "skips a host that doesn't offer the size class asked, and says so when no other takes it",
      () =>
        Effect.sync(() => {
          expect(
            placed([
              classed("a", "medium"),
              classed("b", "medium", "small"),
              up("c"),
            ])
          ).toStrictEqual(["b", "c"]);
          expect(refusal([classed("a", "medium")], "ubuntu")).toMatchObject({
            _tag: "Unsizable",
            message:
              "no smolvm host that offers base ubuntu offers size class small: a offers the size classes medium, not small",
          });
        })
    );

    it.effect(
      "a fleet of smolvm, smol cloud and boat hosts places an ask only on hosts of its runtime, saying of each other host the runtime it runs, and refuses a class its boat plan doesn't offer",
      () =>
        Effect.sync(() => {
          const fleet = [
            up("smolvm-1"),
            withTraits(up("smol-cloud-1"), smolCloud),
            withTraits(up("boat-1"), boat),
          ];

          const boatSmall = asked;

          const odd: Ask = { ...asked, size: "xlarge" };

          expect(
            [smolvm, smolCloud.runtime, boat.runtime].map((runtime) =>
              placed(fleet, "ubuntu", boatSmall, runtime)
            )
          ).toStrictEqual([["smolvm-1"], ["smol-cloud-1"], ["boat-1"]]);
          expect(refusal(fleet, "ubuntu", odd, boat.runtime)).toMatchObject({
            _tag: "Unsizable",
            message:
              "no boat host that offers base ubuntu offers size class xlarge: smolvm-1 runs smolvm; smol-cloud-1 runs smol-cloud; boat-1 offers the size classes small, medium, large, not xlarge",
          });
          expect(
            refusal(fleet, "ubuntu", { ...boatSmall, host: "boat-1" })
          ).toMatchObject({
            _tag: "NotOffered",
            message: "no smolvm host offers base ubuntu: boat-1 runs boat",
          });
        })
    );

    it.effect(
      "an ask that names a host draining, unreachable or unknown answers as that base would were the host the only one",
      () =>
        Effect.sync(() => {
          const others = [up("a"), up("c")];

          for (const named of [draining("b"), silent("b")]) {
            expect(
              refusal([...others, named], "ubuntu", { ...asked, host: "b" })
            ).toStrictEqual(refusal([named], "ubuntu"));
          }

          expect(refusal([draining("b")], "ubuntu")._tag).toBe("NotOffered");
          expect(refusal([silent("b")], "ubuntu")._tag).toBe("Unavailable");
          expect(
            refusal(others, "ubuntu", { ...asked, host: "nope" })
          ).toMatchObject({
            _tag: "NotOffered",
            base: "ubuntu",
            message: "the control plane knows no host nope",
          });
        })
    );

    it.effect(
      "a fleet of a smolvm host and a smol cloud host, which both offer medium, places each runtime's ask on its own host alone",
      () =>
        Effect.sync(() => {
          const fleet = [up("local"), withTraits(up("cloud"), smolCloud)];

          const sized: Ask = { ...asked, size: "medium" };

          expect(placed(fleet, "ubuntu", sized)).toStrictEqual(["local"]);
          expect(
            placed(fleet, "ubuntu", sized, smolCloud.runtime)
          ).toStrictEqual(["cloud"]);

          expect(
            refusal(fleet, "ubuntu", { ...asked, host: "cloud" })
          ).toMatchObject({
            _tag: "NotOffered",
            message: "no smolvm host offers base ubuntu: cloud runs smol-cloud",
          });
        })
    );

    it.effect(
      "a smol cloud host whose plan gives a machine at most 4 vCPUs, 16G of RAM and 200G of disk refuses a smol cloud ask for large Unsizable, naming the classes it offers, though a smolvm host would take it",
      () =>
        Effect.sync(() => {
          const fleet = [up("local"), withTraits(up("cloud"), smolCloud)];

          const big: Ask = { ...asked, size: "large" };

          expect(placed(fleet, "ubuntu", big)).toStrictEqual(["local"]);
          expect(
            refusal(fleet, "ubuntu", big, smolCloud.runtime)
          ).toMatchObject({
            _tag: "Unsizable",
            message:
              "no smol-cloud host that offers base ubuntu offers size class large: local runs smolvm; cloud offers the size classes small, medium, not large",
          });
        })
    );

    it.effect(
      "tells a host that doesn't offer a base from one that gave no reply",
      () =>
        Effect.sync(() => {
          const offersOther = refusal([up("a", ["debian"])], "fedora");
          const noReply = refusal([up("a", ["debian"]), silent("b")], "fedora");

          expect(offersOther._tag).toBe("NotOffered");
          expect(offersOther.message).toContain("a offers debian");
          expect(Action.isUnavailable(noReply)).toBe(true);
          expect(noReply.message).toContain("no smolvm host answered");
          expect(noReply.message).toContain("b failed: connection refused");
        })
    );

    it.effect(
      "a host of another release is passed over, saying why, as no reply that may come",
      () =>
        Effect.sync(() => {
          const refused = refusal([incompatible("b")], "ubuntu");

          expect(placed([incompatible("a"), up("b")])).toStrictEqual(["b"]);
          expect(refused._tag).toBe("NotOffered");
          expect(refused.message).toContain(
            "b can't be used: host b runs clankerbox 0.39.4"
          );
        })
    );
  });

  it.effect(
    "a create, a create from a template and a build that name a host land on that host",
    () =>
      Effect.gen(function* () {
        const served = yield* running({
          hosts: [{ id: "a" }, { id: "b" }, { id: "c" }],
        });

        const client = yield* clientOf(served.url);
        const { id: _unused, ...spec } = request("unused");

        yield* client.createMachine({ ...spec, id: "dev", host: "b" });

        const built = yield* client.buildTemplate({
          ...spec,
          template: "web",
          setup,
          host: "c",
        });

        yield* client.createMachine({ id: "clone", template: "web" });

        expect(yield* hostOf(served, "dev")).toStrictEqual(Option.some("b"));
        expect(built.host).toBe("c");
        expect(yield* hostOf(served, "clone")).toStrictEqual(Option.some("c"));
      })
  );

  it.effect(
    "a create from a template that names a host without a copy says so, and the build it advises lets the same create land there",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
        const client = yield* clientOf(served.url);
        const { id: _unused, ...spec } = request("unused");
        const file = { ...spec, template: "web", setup };

        yield* client.buildTemplate({ ...file, host: "a" });

        const refused = yield* Effect.flip(
          client.createMachine({ id: "clone", template: "web", host: "b" })
        );

        expect(refused).toMatchObject({
          _tag: "NotBuilt",
          template: "web",
          message:
            "build web@1 is on host a, not b; run clankerbox template build on web's template file with --host b to build it there",
        });

        yield* client.buildTemplate({ ...file, host: "b" });

        const clone = yield* client.createMachine({
          id: "clone",
          template: "web",
          host: "b",
        });

        expect([clone.template, clone.phase]).toStrictEqual([
          "web@2",
          "settled",
        ]);
        expect(yield* hostOf(served, "clone")).toStrictEqual(Option.some("b"));
      })
  );

  it.effect("a host set draining takes no new machine", () =>
    Effect.gen(function* () {
      const served = yield* running({
        hosts: [{ id: "a" }, { id: "b" }],
        draining: ["a"],
      });

      const client = yield* clientOf(served.url);

      yield* client.createMachine(request("dev"));

      expect(yield* hostOf(served, "dev")).toStrictEqual(Option.some("b"));
    })
  );

  it.effect("a base no host offers is NotOffered, writing nothing", () =>
    Effect.gen(function* () {
      const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
      const client = yield* clientOf(served.url);

      const error = yield* Effect.flip(
        client.createMachine(request("dev", { base: "fedora" }))
      );

      expect(error._tag).toBe("NotOffered");
      expect(error).toMatchObject({ base: "fedora" });
      expect(yield* served.store.machines).toStrictEqual([]);
    })
  );

  it.effect(
    "with a host down and none offering the base, the create is Unavailable, as the host down might have",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
        const client = yield* clientOf(served.url);
        const [, down] = served.hosts;

        yield* down?.dispose ?? Effect.void;

        const error = yield* Effect.flip(
          client.createMachine(request("dev", { base: "fedora" }))
        );

        expect(error).toMatchObject({ _tag: "Unavailable", readOnly: true });
        expect(yield* served.store.machines).toStrictEqual([]);
      })
  );

  it.effect(
    "with every host down, a create is Unavailable and writes nothing",
    () =>
      Effect.gen(function* () {
        const served = yield* running();
        const client = yield* clientOf(served.url);

        yield* Effect.forEach(served.hosts, ({ dispose }) => dispose);

        const error = yield* Effect.flip(client.createMachine(request("dev")));

        expect(error).toMatchObject({ _tag: "Unavailable", readOnly: true });
        expect(yield* served.store.machines).toStrictEqual([]);
      })
  );

  it.effect(
    "a create skips a host that is down, and lands on one that is up",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
        const client = yield* clientOf(served.url);
        const [down] = served.hosts;

        yield* down?.dispose ?? Effect.void;
        yield* client.createMachine(request("dev"));

        expect(yield* hostOf(served, "dev")).toStrictEqual(Option.some("b"));
      })
  );

  it.effect(
    "a create a host has no room for moves to the next, once the first holds no VM of it",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
        const client = yield* clientOf(served.url);
        const [first, second] = served.hosts;

        first?.fake.failNext("admit", new Capacity({ message: "no room" }));

        const machine = yield* client.createMachine(request("dev"));

        expect([machine.phase, machine.error]).toStrictEqual([
          "settled",
          undefined,
        ]);
        expect(yield* hostOf(served, "dev")).toStrictEqual(Option.some("b"));
        expect(first?.fake.calls.at(-1)).toBe("admit dev");
        expect(first?.fake.machines.has("dev")).toBe(false);
        expect(second?.fake.calls).toContain("create dev");
      })
  );

  it.effect(
    "a create a full host refuses moves on to the next host of its runtime, passing over a host of another, and fails Capacity where none is left",
    () =>
      Effect.gen(function* () {
        const served = yield* running({
          hosts: [{ id: "a" }, { id: "mac", as: "tart" }, { id: "c" }],
        });

        const client = yield* clientOf(served.url);
        const [first, mac, third] = served.hosts;

        first?.fake.failNext("admit", new Capacity({ message: "no room" }));

        const moved = yield* client.createMachine(request("dev"));

        first?.fake.failNext("admit", new Capacity({ message: "no room" }));
        third?.fake.failNext("admit", new Capacity({ message: "still none" }));

        const full = yield* Effect.flip(client.createMachine(request("big")));

        expect([moved.runtime, yield* hostOf(served, "dev")]).toStrictEqual([
          "smolvm",
          Option.some("c"),
        ]);
        expect([full._tag, full.message]).toStrictEqual([
          "Capacity",
          "still none",
        ]);
        expect(mac?.fake.calls).toStrictEqual([]);
      })
  );

  it.effect(
    "only a Capacity moves a create on: any other failure ends it",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
        const client = yield* clientOf(served.url);
        const [first, second] = served.hosts;

        first?.fake.failNext(
          "create",
          new Internal({ message: "krun EINVAL" })
        );

        const error = yield* Effect.flip(client.createMachine(request("dev")));

        expect([error._tag, error.message]).toStrictEqual([
          "Internal",
          "krun EINVAL",
        ]);
        expect(yield* hostOf(served, "dev")).toStrictEqual(Option.some("a"));
        expect(second?.fake.calls).not.toContain("create dev");
      })
  );

  it.effect(
    "with every host full, a create fails with the last host's Capacity",
    () =>
      Effect.gen(function* () {
        const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
        const client = yield* clientOf(served.url);

        for (const { fake } of served.hosts) {
          fake.failNext("admit", new Capacity({ message: `no room` }));
        }

        const error = yield* Effect.flip(client.createMachine(request("dev")));
        const shown = yield* client.getMachine({ id: "dev" });

        expect(error._tag).toBe("Capacity");
        expect([shown.state, shown.phase]).toStrictEqual(["missing", "failed"]);
        expect(
          served.hosts.flatMap(({ fake }) => [...fake.machines.values()])
        ).toStrictEqual([]);
      })
  );

  it.effect(
    "a create moves past a full host, and a later one lands on it once it has room",
    () =>
      Effect.gen(function* () {
        const served = yield* running({
          hosts: [{ id: "a" }, { id: "b" }],
          runtime: { runtime: { ramBudgetMib: 4096 } },
        });

        const client = yield* clientOf(served.url);

        yield* client.createMachine(request("first"));
        yield* client.createMachine(request("second"));
        yield* client.deleteMachine({ id: "first" });
        yield* client.createMachine(request("third"));

        expect(yield* hostOf(served, "second")).toStrictEqual(Option.some("b"));
        expect(yield* hostOf(served, "third")).toStrictEqual(Option.some("a"));
      })
  );

  const builtOnSecond = Effect.gen(function* () {
    const served = yield* running({ hosts: [{ id: "a" }, { id: "b" }] });
    const client = yield* clientOf(served.url);
    const [first] = served.hosts;

    yield* first?.dispose ?? Effect.void;
    yield* client.buildTemplate({
      ...request("unused"),
      template: "web",
      setup,
    });

    if (first !== undefined) {
      yield* restartedHost(first);
    }

    return { served, client };
  });

  it.effect(
    "a create from a template goes to the host holding its build, past one before it in config order",
    () =>
      Effect.gen(function* () {
        const { served, client } = yield* builtOnSecond;
        const [, second] = served.hosts;

        const machine = yield* client.createMachine({
          id: "dev",
          template: "web",
        });

        expect(machine.template).toBe("web@1");
        expect(yield* hostOf(served, "dev")).toStrictEqual(Option.some("b"));
        expect(second?.fake.calls).toContain("restore dev");
      })
  );

  it.effect(
    "a create from a template whose holder is full fails Capacity, and never moves to a host without the build",
    () =>
      Effect.gen(function* () {
        const { served, client } = yield* builtOnSecond;
        const [first, second] = served.hosts;

        second?.fake.failNext("admit", new Capacity({ message: "no room" }));

        const error = yield* Effect.flip(
          client.createMachine({ id: "dev", template: "web" })
        );

        expect(error._tag).toBe("Capacity");
        expect(
          first?.fake.calls.filter((call) => call.endsWith(" dev"))
        ).toStrictEqual([]);
      })
  );
});
