import { Duration, Effect } from "effect";

import { readTimeout, replyTimeout } from "./api.ts";
import {
  hostSessionWait,
  session,
  sessionClient,
  settle,
  transport,
} from "./client.ts";
import type { Connection } from "./client.ts";
import { located } from "./errors.ts";

const timeout = Duration.sum(
  hostSessionWait,
  Duration.sum(readTimeout, replyTimeout)
);

export const openSession = Effect.fnUntraced(
  function* (connection: Connection, id: string) {
    const options = yield* transport(connection, "caller");
    const connect = yield* sessionClient(options, session);

    return yield* settle(connect({ id }), {
      url: "socket" in connection ? connection.socket : connection.url,
      timeout,
      timedOut: `timed out after ${Duration.format(timeout)}`,
      readOnly: true,
      what: `session ${id}`,
      check: "open a fresh session",
    });
  },
  (effect, _connection, id) =>
    Effect.mapError(effect, (error) =>
      located(error, { action: "session", id })
    )
);
