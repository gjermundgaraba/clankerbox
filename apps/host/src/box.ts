import { Context } from "effect";

import type { ReservedPorts } from "./settings.ts";

export interface Facts {
  readonly uid: number | undefined;
  readonly ephemeralPorts: ReservedPorts;
}

export class Box extends Context.Service<Box, Facts>()(
  "@clankerbox/host/Box"
) {}
