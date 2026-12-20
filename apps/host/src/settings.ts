import { Schema } from "effect";

export interface HostSettings {
  readonly id: string;
  readonly stateDir: string;
  readonly bases: ReadonlyMap<string, string>;
}

const controlPlaneUrl = Schema.String.check(
  Schema.makeFilter(
    (url) =>
      (/^https:\/\/[^@/?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(url) &&
        URL.canParse(url)) ||
      "an HTTPS URL without credentials, a query or a fragment"
  )
);

export const ControlPlane = Schema.Union([
  Schema.Struct({ socket: Schema.NonEmptyString }),
  Schema.Struct({ url: controlPlaneUrl }),
]);

export type ControlPlane = typeof ControlPlane.Type;
