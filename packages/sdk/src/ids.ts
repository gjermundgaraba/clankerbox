import { Schema } from "effect";
import { Hex } from "effect/encoding";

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

const copyPrefix = "built-";

const copyDigits = 16;

const buildCopyPattern = new RegExp(
  `^${copyPrefix}[0-9a-f]{${copyDigits}}$`,
  "u"
);

export const buildCopyName = (): string =>
  `${copyPrefix}${Hex.encode(
    globalThis.crypto.getRandomValues(new Uint8Array(copyDigits / 2))
  )}`;

export const isBuildCopy = (name: string): boolean =>
  buildCopyPattern.test(name);

/** A name a client gives a checkpoint, which never begins as a build's copy does. */
export const CheckpointName = Name.check(
  Schema.makeFilter(
    (name: string) =>
      !name.startsWith(copyPrefix) ||
      `a checkpoint's name doesn't begin ${copyPrefix}, which names template builds' copies`
  )
);
