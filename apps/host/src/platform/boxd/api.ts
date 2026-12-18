import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import type { Client } from "@grpc/grpc-js";
import { Effect, Schema } from "effect";

import type { Sizes } from "../../runtime.ts";
import { authorize, connect, open, unary } from "./wire.ts";

export const Settings = Schema.Struct({
  apiKeyFile: Schema.NonEmptyString,
  organization: Schema.NonEmptyString,
  region: Schema.Literals(["fra", "nyc"]),
});

export type Settings = typeof Settings.Type;

export interface Vm extends Sizes {
  readonly id: string;
  readonly state: string;
  readonly source: string | undefined;
  readonly instance: string | undefined;
  readonly owned: boolean;
  readonly private: boolean;
  readonly timersOff: boolean;
}

const uuid = Schema.String.check(Schema.isUUID());
const strings = Schema.Array(Schema.String);
const dictionary = Schema.Record(Schema.String, Schema.String);

const spec = Schema.NullOr(
  Schema.Struct({
    version: Schema.Int,
    labels: dictionary,
    env: dictionary,
    connections: dictionary,
    agents: strings,
    secrets: strings,
  })
);

const machine = Schema.Struct({
  vmId: uuid,
  status: Schema.String,
  vcpu: Schema.Int,
  memoryBytes: Schema.Int,
  diskBytes: Schema.Int,
  sourceInfo: Schema.NullOr(
    Schema.Struct({ kind: Schema.String, id: Schema.String })
  ),
  createdSpec: spec,
  spec,
  orgId: Schema.String,
  org: Schema.String,
  billingOrgId: Schema.String,
  region: Schema.String,
  os: Schema.String,
  networks: strings,
  isolated: Schema.Boolean,
  sshDisabled: Schema.Boolean,
  autoSuspendTimeoutSecs: Schema.Int,
  autoHibernateTimeoutSecs: Schema.Int,
  autoDestroyTimeoutSecs: Schema.Int,
  deleteAtMs: Schema.Int,
  deleteAfterCron: Schema.String,
});

const MiB = 1024 * 1024;
const GiB = MiB * 1024;

const mark = "cbx-instance";

const read =
  (organization: string, region: string) =>
  (vm: typeof machine.Type): Vm => ({
    id: vm.vmId,
    instance:
      vm.createdSpec?.version === 1 ? vm.createdSpec.labels[mark] : undefined,
    source:
      vm.sourceInfo?.kind === "fork" && Schema.is(uuid)(vm.sourceInfo.id)
        ? vm.sourceInfo.id
        : undefined,
    state: vm.status.toLowerCase(),
    cpu: vm.vcpu,
    memoryMiB: vm.memoryBytes / MiB,
    diskGiB: vm.diskBytes / GiB,
    // Why: Only its owner can read a private machine, even with org admin rights.
    owned:
      vm.billingOrgId === organization &&
      vm.region === region &&
      vm.orgId === "" &&
      vm.org === "",
    private:
      vm.os === "linux" &&
      vm.isolated &&
      vm.networks.length === 0 &&
      vm.sshDisabled &&
      vm.createdSpec?.version === 1 &&
      vm.spec?.version === 1 &&
      vm.spec.agents.length === 0 &&
      vm.spec.secrets.length === 0 &&
      Object.keys(vm.spec.env).length === 0 &&
      Object.keys(vm.spec.connections).length === 0,
    timersOff:
      vm.autoSuspendTimeoutSecs === 0 &&
      vm.autoHibernateTimeoutSecs === 0 &&
      vm.autoDestroyTimeoutSecs === 0 &&
      vm.deleteAtMs === 0 &&
      vm.deleteAfterCron === "",
  });

const routes = Schema.Struct({
  proxies: Schema.Array(
    Schema.Struct({
      vmId: Schema.String,
      isDefault: Schema.Boolean,
      auth: Schema.Boolean,
      authSetting: Schema.String,
      authSource: Schema.String,
    })
  ),
});

const limits = Schema.Struct({
  orgId: Schema.NonEmptyString,
  maxVms: Schema.Int,
  vmCount: Schema.Int,
});

const noVars = Schema.Struct({ vars: Schema.Array(Schema.Unknown) });
const noPorts = Schema.Struct({ forwards: Schema.Array(Schema.Unknown) });

export const fromClients = Effect.fnUntraced(function* (
  { organization, region }: Pick<Settings, "organization" | "region">,
  home: Client,
  regional: Client,
  inventory: Client
) {
  const account = unary(home);
  const call = unary(regional);
  const fleet = unary(inventory);

  const { userId } = yield* account(
    "Whoami",
    {},
    Schema.Struct({ userId: Schema.NonEmptyString })
  );

  const quota = Effect.gen(function* () {
    const { orgId, maxVms, vmCount } = yield* account(
      "GetOrgMachineLimit",
      {},
      limits
    );

    if (orgId !== organization || maxVms === 0) {
      return yield* new Internal({
        message:
          "Boxd member key must match the configured organization and report its machine limit",
      });
    }

    if (region === "fra") {
      return { limit: maxVms, used: vmCount };
    }

    const { vms } = yield* fleet(
      "ListVms",
      { allContexts: true },
      Schema.Struct({
        vms: Schema.Array(
          Schema.Struct({ billingOrgId: Schema.String, region: Schema.String })
        ),
      })
    );

    return {
      limit: maxVms,
      used: vms.filter(
        (vm) => vm.billingOrgId === organization && vm.region === region
      ).length,
    };
  });

  yield* quota;

  const privateAccount = Effect.gen(function* () {
    const { enabled } = yield* account(
      "GetOrgProxyAuthDefault",
      { orgId: organization },
      Schema.Struct({ enabled: Schema.Boolean })
    );

    if (!enabled) {
      return yield* new Internal({
        message: "Boxd organization must require proxy sign-in",
      });
    }

    const { orgs } = yield* account(
      "ListOrgs",
      {},
      Schema.Struct({
        orgs: Schema.Array(
          Schema.Struct({ id: Schema.String, slug: Schema.String })
        ),
      })
    );

    const slug = orgs.find((org) => org.id === organization)?.slug;

    if (slug === undefined || slug.length === 0) {
      return yield* new Internal({
        message: "Boxd did not identify the configured organization",
      });
    }

    const empty = (org: string, kind: string) =>
      Effect.gen(function* () {
        const { vars } = yield* account("ListVars", { org, kind }, noVars);

        if (vars.length !== 0) {
          return yield* new Internal({
            message:
              "Boxd organization and member must have no variables or secrets",
          });
        }
      });

    yield* Effect.all(
      [
        empty(slug, "env"),
        empty(slug, "secret"),
        empty("", "env"),
        empty("", "secret"),
      ],
      { concurrency: 4, discard: true }
    );
  });

  yield* privateAccount;

  const view = read(organization, region);

  const get = Effect.fnUntraced(function* (vmId: string) {
    const vm = yield* call("GetVm", { vmId }, Schema.UndefinedOr(machine));

    if (vm === undefined) {
      return;
    }

    if (vm.vmId !== vmId) {
      return yield* new Internal({ message: "Boxd returned another machine" });
    }

    return view(vm);
  });

  const check = Effect.fnUntraced(function* (vm: string) {
    const [{ forwards }, { proxies }] = yield* Effect.all(
      [
        call("ListExposedPorts", { vm }, noPorts),
        call("ListProxies", { vm }, routes),
        privateAccount,
      ],
      { concurrency: 3 }
    );

    if (forwards.length !== 0) {
      return yield* new Internal({ message: "Boxd machine has exposed ports" });
    }

    if (
      !proxies.some((proxy) => proxy.isDefault) ||
      !proxies.every(
        (proxy) =>
          proxy.vmId === vm &&
          proxy.auth &&
          proxy.authSetting === "on" &&
          proxy.authSource === "proxy"
      )
    ) {
      return yield* new Internal({
        message: "Every Boxd proxy must explicitly require sign-in",
      });
    }
  });

  return {
    account: JSON.stringify([organization, userId, region]),
    quota,
    get,
    check,
    list: fleet(
      "ListVms",
      { allContexts: true, owner: userId },
      Schema.Struct({ vms: Schema.Array(machine) })
    ).pipe(Effect.map(({ vms }) => vms.map(view))),
    fork: (sourceVmId: string, instance: string) =>
      call(
        "ForkVm",
        {
          sourceVmId,
          name: `cbx-${instance}`,
          config: { network: { ssh: false } },
          isolated: true,
          labels: { [mark]: instance },
          deleteAfterSecs: 0,
        },
        Schema.Struct({ vmId: uuid })
      ).pipe(Effect.map(({ vmId }) => vmId)),
    start: (vmId: string) =>
      Effect.asVoid(call("StartVm", { vmId }, Schema.Unknown)),
    stop: (vmId: string) =>
      Effect.asVoid(call("StopVm", { vmId }, Schema.Unknown)),
    remove: (vmId: string) =>
      Effect.asVoid(call("DestroyVm", { vmId }, Schema.Unknown)),
    resize: (vmId: string, size: Sizes) =>
      Effect.asVoid(
        call(
          "ResizeVm",
          { vmId, vcpu: size.cpu, memoryBytes: size.memoryMiB * MiB },
          Schema.Unknown
        )
      ),
    disableHibernate: (vmId: string) =>
      Effect.asVoid(
        call(
          "SetAutoHibernateTimeout",
          { vmId, timeoutSecs: 0 },
          Schema.Unknown
        )
      ),
    open: open(regional),
  };
});

export type Api = Effect.Success<ReturnType<typeof fromClients>>;

export const make = Effect.fnUntraced(function* (settings: Settings) {
  const auth = yield* authorize(settings.apiKeyFile);
  const home = yield* connect("boxd.sh:9443", auth);

  const address =
    settings.region === "fra" ? "boxd.sh:9443" : "nyc.boxd.sh:9443";

  const regional =
    settings.region === "fra" ? home : yield* connect(address, auth);

  const inventory = yield* connect(address, auth, "inventory");

  return yield* fromClients(settings, home, regional, inventory);
});
