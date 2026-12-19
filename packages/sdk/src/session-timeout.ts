import { Duration } from "effect";

import { readTimeout, replyTimeout } from "./api.ts";

export const hostSessionWait = Duration.minutes(1);

export const sessionTimeout = Duration.sum(
  hostSessionWait,
  Duration.sum(readTimeout, replyTimeout)
);
