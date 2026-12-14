import { Duration } from "effect";

import { serveBoat } from "../serving.ts";

const warmSeconds = process.env["CLANKERBOX_FAKE_BOAT_WARM_SECONDS"];

serveBoat(
  import.meta.filename,
  warmSeconds === undefined ? undefined : Duration.seconds(Number(warmSeconds))
);
