import { IpAddress, Port } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Schema } from "effect";

const labelPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u;

const Hostname = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.makeFilter(
    (name) =>
      name.split(".").every((label) => labelPattern.test(label)) || "a DNS name"
  )
);

const TcpPublication = Schema.Struct({
  address: IpAddress,
  host: Hostname,
  firstPort: Port,
  lastPort: Port,
}).check(
  Schema.makeFilter(
    ({ firstPort, lastPort }) =>
      firstPort <= lastPort || "firstPort must not exceed lastPort"
  )
);

const HttpPublication = Schema.Struct({
  address: IpAddress,
  port: Port,
  domain: Hostname.check(
    Schema.isMaxLength(216),
    Schema.makeFilter(
      (name) =>
        URL.canParse(`https://endpoint.${name}/`) ||
        "a domain for HTTPS subdomains"
    )
  ),
  cert: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
});

export const Publishing = Schema.Struct({
  tcp: Schema.optionalKey(TcpPublication),
  http: Schema.optionalKey(HttpPublication),
});

export type Publishing = typeof Publishing.Type;

export interface ServerSettings {
  readonly publish?: Publishing;
  readonly idleStopSeconds?: number | undefined;
  readonly stateDir: string;
  readonly recheck: Duration.Duration;
  readonly failedRowsLast: Duration.Duration;
}

export const defaultRecheck = Duration.seconds(30);

export const defaultFailedRowsLast = Duration.days(1);
