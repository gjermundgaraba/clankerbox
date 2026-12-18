import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { Effect, Redacted } from "effect";
import { HttpBody, HttpClient } from "effect/http";

import { http } from "../src/node.ts";

export const testTls = {
  cert: `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUAefLIV/Ow56QD54V8ZjeBV9mTKkwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTEyMzIzMDgzOFoYDzIxMjYxMDMw
MjMwODM4WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQehrGV6JVSa+njkNJdYF/7JHh9OTsAOr00F56KAODq96ryOPx6s9+8
4Z9jvCBNY0YkV09aa3ppZ47QYY1fHypYo2QwYjAdBgNVHQ4EFgQUNP+67C9AoUgW
ruf1HoHGR6H7AsowHwYDVR0jBBgwFoAUNP+67C9AoUgWruf1HoHGR6H7AsowDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC
IQDDt9bqpYQcJgmbjd4/RCjw+YbWEXsIKYkEsUpy9BOXDQIgEcVX/VB8NBO7XPZG
GHqrj0OTx5uDEe7E56dqrTrm+Mo=
-----END CERTIFICATE-----`,
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgxsickRilJzehnkO2
fiHSjWZ83MD/sknBHkveGvi5HtqhRANCAAQehrGV6JVSa+njkNJdYF/7JHh9OTsA
Or00F56KAODq96ryOPx6s9+84Z9jvCBNY0YkV09aa3ppZ47QYY1fHypY
-----END PRIVATE KEY-----`,
};

setDefaultCACertificates([...getCACertificates(), testTls.cert]);

export const callerToken = Redacted.make(`cbx_${"a".repeat(64)}`);
export const hostToken = Redacted.make(`cbxh_${"b".repeat(64)}`);

export const postTo = (
  prefix: "api" | "host",
  defaults: Record<string, string>
) =>
  Effect.fnUntraced(function* (
    url: string,
    name: string,
    body: unknown,
    headers: Record<string, string> = defaults
  ) {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const upgrade = name === "session";
    const path = upgrade ? "/session" : `/${prefix}/${name}`;

    const response = yield* client.post(`${url}${path}`, {
      headers: upgrade
        ? { connection: "Upgrade", upgrade: "clankerbox-session", ...headers }
        : headers,
      body: HttpBody.jsonUnsafe(body),
    });

    return {
      status: response.status,
      body: response.status === 101 ? "" : yield* response.text,
    };
  }, Effect.provide(http));
