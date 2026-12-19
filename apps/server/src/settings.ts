import { Duration } from "effect";

import type { Member } from "./hosts.ts";

export interface ServerSettings {
  readonly idleStopSeconds?: number | undefined;
  readonly stateDir: string;
  readonly hosts: readonly Member[];
  readonly recheck: Duration.Duration;
  readonly failedRowsLast: Duration.Duration;
}

export const defaultRecheck = Duration.seconds(30);

export const defaultFailedRowsLast = Duration.days(1);
