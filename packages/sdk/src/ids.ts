import { Schema } from "effect";

export const RequestId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u, {
    message:
      "a request ID is 1 to 128 letters, digits, '-' and '_', starting with a letter or digit",
  })
);

/** Save this before submitting a build or machine change to recover a lost reply with lookupRequest. */
export const newRequestId = (): string => globalThis.crypto.randomUUID();

const hostIdPattern = /^[a-z][a-z0-9-]{0,31}$/u;

const hostIdRule =
  "a host ID is 1 to 32 lowercase letters, digits and '-', starting with a letter";

export const maxNameLength = 62;

const namePattern = /^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/u;

const nameRule = `a name is 1 to ${maxNameLength} characters: it starts with a letter, then letters, digits and '-', with no '--' and no '-' at the end`;

const isName = (name: string): boolean =>
  name.length <= maxNameLength && namePattern.test(name);

/** A runtime's name, as its host's config and its registry entry give it. */
export const RuntimeName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u, {
    message:
      "a runtime's name is 1 to 32 lowercase letters, digits and '-', starting with a letter",
  })
).pipe(Schema.brand("RuntimeName"));

export type RuntimeName = typeof RuntimeName.Type;

export const HostId = Schema.String.check(
  Schema.isPattern(hostIdPattern, { message: hostIdRule })
);

/** Unique per resource type, across every host. A machine's ID is its name. */
export const Name = Schema.String.check(
  Schema.makeFilter((name: string) => isName(name) || nameRule)
);
