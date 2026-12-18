import { fromJSON } from "@grpc/proto-loader";

// Wire fields from https://github.com/boxd-sh/sdk/blob/ff7d49358ab828dc26141fa58e72adb4f3587014/proto/api.proto
const field = (id: number, type: string) => ({ id, type });
const repeated = (id: number, type: string) => ({ id, type, rule: "repeated" });
const map = (id: number) => ({ id, type: "string", keyType: "string" });

const rpc = (requestType: string, responseType = "Empty") => ({
  comment: "",
  requestType,
  responseType,
});

const methods = {
  Whoami: rpc("Empty", "WhoamiResponse"),
  GetOrgMachineLimit: rpc("Empty", "GetOrgMachineLimitResponse"),
  ListOrgs: rpc("Empty", "ListOrgsResponse"),
  ListVars: rpc("ListVarsRequest", "VarListReply"),
  GetOrgProxyAuthDefault: rpc("Org", "GetOrgProxyAuthDefaultResponse"),
  ListProxies: rpc("ListProxiesRequest", "ListProxiesResponse"),
  ListExposedPorts: rpc("ListExposedPortsRequest", "ListExposedPortsResponse"),
  GetVm: rpc("Vm", "GetVmResponse"),
  ListVms: rpc("ListVmsRequest", "ListVmsResponse"),
  ForkVm: rpc("ForkVmRequest", "Vm"),
  StartVm: rpc("Vm"),
  StopVm: rpc("Vm"),
  DestroyVm: rpc("Vm"),
  ResizeVm: rpc("ResizeVmRequest"),
  SetAutoHibernateTimeout: rpc("SetAutoHibernateTimeoutRequest"),
  Exec: {
    ...rpc("ExecChunk", "ExecChunk"),
    requestStream: true,
    responseStream: true,
  },
};

export type Unary = Exclude<keyof typeof methods, "Exec">;

const nested = {
  BoxdApi: { methods },
  Empty: { fields: {} },
  Vm: { fields: { vmId: field(1, "string") } },
  Org: { fields: { orgId: field(1, "string") } },
  WhoamiResponse: { fields: { userId: field(1, "string") } },
  GetOrgMachineLimitResponse: {
    fields: {
      orgId: field(1, "string"),
      maxVms: field(3, "uint32"),
      vmCount: field(4, "uint32"),
    },
  },
  ListOrgsResponse: { fields: { orgs: repeated(1, "OrgSummary") } },
  OrgSummary: { fields: { id: field(1, "string"), slug: field(4, "string") } },
  ListVarsRequest: {
    fields: { org: field(1, "string"), kind: field(2, "string") },
  },
  VarListReply: { fields: { vars: repeated(1, "Empty") } },
  GetOrgProxyAuthDefaultResponse: { fields: { enabled: field(1, "bool") } },
  ListProxiesRequest: { fields: { vm: field(2, "string") } },
  ListProxiesResponse: { fields: { proxies: repeated(1, "ProxyInfo") } },
  ProxyInfo: {
    fields: {
      isDefault: field(5, "bool"),
      vmId: field(7, "string"),
      auth: field(10, "bool"),
      authSetting: field(11, "string"),
      authSource: field(12, "string"),
    },
  },
  ListExposedPortsRequest: { fields: { vm: field(1, "string") } },
  ListExposedPortsResponse: { fields: { forwards: repeated(1, "Empty") } },
  ListVmsRequest: {
    fields: { allContexts: field(2, "bool"), owner: field(5, "string") },
  },
  ListVmsResponse: { fields: { vms: repeated(1, "GetVmResponse") } },
  GetVmResponse: {
    fields: {
      vmId: field(1, "string"),
      status: field(5, "string"),
      diskBytes: field(7, "uint64"),
      autoSuspendTimeoutSecs: field(8, "uint32"),
      org: field(10, "string"),
      autoHibernateTimeoutSecs: field(13, "uint32"),
      vcpu: field(15, "uint32"),
      memoryBytes: field(16, "uint64"),
      autoDestroyTimeoutSecs: field(19, "uint32"),
      orgId: field(22, "string"),
      billingOrgId: field(23, "string"),
      sourceInfo: field(24, "VmSource"),
      networks: repeated(25, "string"),
      isolated: field(26, "bool"),
      deleteAtMs: field(30, "int64"),
      deleteAfterCron: field(31, "string"),
      spec: field(35, "MachineSpec"),
      createdSpec: field(36, "MachineSpec"),
      sshDisabled: field(41, "bool"),
      region: field(42, "string"),
      os: field(43, "string"),
    },
  },
  VmSource: { fields: { kind: field(1, "string"), id: field(4, "string") } },
  MachineSpec: {
    fields: {
      version: field(1, "uint32"),
      labels: map(4),
      env: map(8),
      connections: map(9),
      agents: repeated(10, "string"),
      secrets: repeated(12, "string"),
    },
  },
  ForkVmRequest: {
    fields: {
      sourceVmId: field(1, "string"),
      name: field(2, "string"),
      config: field(3, "VmConfig"),
      isolated: field(6, "bool"),
      labels: map(7),
      deleteAfterSecs: field(8, "uint64"),
    },
  },
  VmConfig: { fields: { network: field(5, "NetworkConfig") } },
  NetworkConfig: { fields: { ssh: field(1, "bool") } },
  ResizeVmRequest: {
    fields: {
      vmId: field(1, "string"),
      vcpu: field(2, "uint32"),
      memoryBytes: field(3, "uint64"),
    },
  },
  SetAutoHibernateTimeoutRequest: {
    fields: { vmId: field(1, "string"), timeoutSecs: field(2, "uint32") },
  },
  ExecChunk: {
    fields: {
      data: field(1, "bytes"),
      stdin: field(2, "bool"),
      tty: field(3, "bool"),
      command: field(4, "string"),
      vmId: field(5, "string"),
      exitCode: field(6, "int32"),
      isStderr: field(10, "bool"),
    },
  },
};

const definition = fromJSON(
  { nested: { "boxd.api.v1": { nested } } },
  { defaults: true, longs: Number }
)["boxd.api.v1.BoxdApi"];

if (!definition || !("Exec" in definition)) {
  throw new Error("Invalid BoxdApi protocol");
}

export const service = definition;

export const method = (name: Unary | "Exec") => {
  const found = service[name];

  if (found === undefined) {
    throw new Error(`Unknown Boxd method ${name}`);
  }

  return found;
};
