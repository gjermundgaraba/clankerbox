export interface PortRange {
  readonly first: number;
  readonly last: number;
}

export interface ReservedPorts extends PortRange {
  readonly owner: string;
}

export const defaultMachinePorts: PortRange = { first: 10_000, last: 19_999 };

export interface HostSettings {
  readonly id: string;
  readonly publishAddress: string;
  readonly stateDir: string;
  readonly bases: ReadonlyMap<string, string>;
  readonly machinePorts: PortRange;
}
