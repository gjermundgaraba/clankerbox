import type { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Context } from "effect";
import type { Effect, Redacted } from "effect";

import type { Member } from "./hosts.ts";

export interface Grant {
  readonly valid: () => boolean;
  readonly revoked: Effect.Effect<void>;
}

export interface Fleet {
  readonly members: readonly Member[];
  readonly revoked: readonly string[];
}

export interface Interface {
  readonly fleet: Effect.Effect<Fleet, Internal>;
  readonly authenticate: (
    id: string,
    token: Redacted.Redacted
  ) => Effect.Effect<Grant | undefined>;
}

export class Authority extends Context.Service<Authority, Interface>()(
  "@clankerbox/server/Authority"
) {}
