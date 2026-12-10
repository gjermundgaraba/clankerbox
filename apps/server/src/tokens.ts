import { CurrentCaller, mintToken } from "@clankerbox/serving/callers";
import { Invalid, NotFound } from "@gjermundgaraba/clankerbox-sdk";
import type { MintRequest, Token } from "@gjermundgaraba/clankerbox-sdk";
import { DateTime, Effect, Option, Redacted } from "effect";

import type { Store, TokenRow } from "./store.ts";

const tokenOf = (row: TokenRow): Token => ({
  name: row.name,
  mintedAt: row.mintedAt,
  ...(row.mintedBy === undefined ? {} : { mintedBy: row.mintedBy }),
  ...(row.revokedAt === undefined ? {} : { revokedAt: row.revokedAt }),
});

export const unrevoked = (store: Store["Service"]) =>
  store.tokens.pipe(
    Effect.map((rows) =>
      rows.filter(({ revokedAt }) => revokedAt === undefined)
    ),
    Effect.orDie
  );

export const tokensIn = (store: Store["Service"]) => ({
  list: Effect.map(store.tokens, (rows) => rows.map(tokenOf)),
  mint: (name: string, mintedBy: string | undefined) =>
    Effect.gen(function* () {
      const { token, hash } = mintToken("caller", name);

      const row: TokenRow = {
        name,
        hash,
        mintedBy,
        mintedAt: yield* DateTime.now,
        revokedAt: undefined,
      };

      yield* store.insertToken(row);

      return { ...tokenOf(row), token };
    }),
  revoke: (name: string) =>
    Effect.gen(function* () {
      const revoked = yield* store.revokeToken(name, yield* DateTime.now);

      return yield* Option.match(revoked, {
        onNone: () =>
          Effect.fail(new NotFound({ message: `no token ${name}`, id: name })),
        onSome: (row) => Effect.succeed(tokenOf(row)),
      });
    }),
});

export const tokenActions = (enabled: boolean, store: Store["Service"]) => {
  const kept = tokensIn(store);

  const enabledOnly = enabled
    ? Effect.void
    : Effect.fail(
        new Invalid({
          message:
            "this control plane's config doesn't set tokens, so it takes every caller and keeps no tokens",
        })
      );

  return {
    listTokens: () => Effect.andThen(enabledOnly, kept.list),
    mintToken: ({ name }: MintRequest) =>
      Effect.gen(function* () {
        yield* enabledOnly;

        const caller = yield* CurrentCaller;
        const added = yield* kept.mint(name, caller?.name);

        return { ...added, token: Redacted.value(added.token) };
      }),
    revokeToken: ({ name }: { readonly name: string }) =>
      Effect.andThen(enabledOnly, kept.revoke(name)),
  };
};
