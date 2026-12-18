export interface HostSettings {
  readonly id: string;
  readonly stateDir: string;
  readonly bases: ReadonlyMap<string, string>;
}
