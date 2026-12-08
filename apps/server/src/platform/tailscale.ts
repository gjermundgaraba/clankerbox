import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { Tailnet } from "../tailnet.ts";

const Tags = Schema.NonEmptyArray(
  Schema.String.check(
    // https://github.com/tailscale/tailscale/blob/v1.104.6/tailcfg/tailcfg.go#L766-L785
    Schema.isPattern(/^tag:[A-Za-z][A-Za-z0-9-]*$/u, {
      message: "a tag, such as tag:clankerbox-machine",
    })
  )
);

export const TailnetSettings = Schema.Struct({
  oauthClient: Schema.Struct({
    id: Schema.String.check(Schema.isNonEmpty()),
    secret: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty())),
  }),
  tags: Tags,
  buildTags: Schema.optionalKey(Tags),
});

export type TailnetSettings = typeof TailnetSettings.Type;

const apiUrl = "https://api.tailscale.com/api/v2";

const keyLifetime = Duration.hours(1);

export const mintWithin = Duration.seconds(30);

const Token = Schema.Struct({ access_token: Schema.String });

const MintedKey = Schema.Struct({ key: Schema.String });

const failed = (what: string) => (error: { readonly message: string }) =>
  new Internal({ message: `Tailscale ${what}: ${error.message}` });

export const make = (
  settings: TailnetSettings,
  url = apiUrl
): Effect.Effect<Tailnet["Service"], never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    const token = http
      .execute(
        HttpClientRequest.post(`${url}/oauth/token`).pipe(
          HttpClientRequest.bodyUrlParams({
            client_id: settings.oauthClient.id,
            client_secret: Redacted.value(settings.oauthClient.secret),
          })
        )
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Token)),
        Effect.mapError(failed("refused the OAuth client"))
      );

    const keyFor = (tags: readonly string[]) =>
      Effect.gen(function* () {
        const { access_token } = yield* token;

        const minted = yield* http
          .execute(
            HttpClientRequest.post(`${url}/tailnet/-/keys`).pipe(
              HttpClientRequest.bearerToken(access_token),
              HttpClientRequest.acceptJson,
              HttpClientRequest.bodyJsonUnsafe({
                capabilities: {
                  devices: {
                    create: {
                      reusable: false,
                      ephemeral: true,
                      preauthorized: true,
                      tags,
                    },
                  },
                },
                expirySeconds: Duration.toSeconds(keyLifetime),
              })
            )
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(MintedKey)),
            Effect.mapError(failed("didn't mint a key"))
          );

        return Redacted.make(minted.key);
      }).pipe(
        Effect.timeoutOrElse({
          duration: mintWithin,
          orElse: () =>
            Effect.fail(
              new Internal({
                message: `Tailscale didn't mint a key within ${Duration.format(mintWithin)}`,
              })
            ),
        })
      );

    return {
      mint: keyFor(settings.tags),
      mintBuild: keyFor(settings.buildTags ?? settings.tags),
    };
  });

export const layer = (
  settings: TailnetSettings
): Layer.Layer<Tailnet, never, HttpClient.HttpClient> =>
  Layer.effect(Tailnet, make(settings));
