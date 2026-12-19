import { Invalid } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";
import { Flag } from "effect/cli";

import { LocalProcess } from "./command.ts";

export const envFlag = Flag.String("env").pipe(
  Flag.withMetavar("NAME"),
  Flag.withDescription(
    "Read a variable from this environment for this operation's scripts only. Repeat for more. Inline values are not accepted."
  ),
  Flag.atLeast(0)
);

export const environment = Effect.fnUntraced(function* (
  entries: readonly string[],
  env: LocalProcess["Service"]["env"],
  mode: "names" | "assignments"
) {
  const pairs: Array<readonly [string, string]> = [];

  for (const text of entries) {
    const at = text.indexOf("=");

    if (at === -1) {
      const value = env[text];

      if (!Object.hasOwn(env, text) || value === undefined) {
        return yield* new Invalid({
          message: "--env NAME requires a variable set in this environment",
        });
      }

      pairs.push([text, value]);
    } else if (mode === "names") {
      return yield* new Invalid({
        message: "--env takes a name, not an inline value",
      });
    } else {
      pairs.push([text.slice(0, at), text.slice(at + 1)]);
    }
  }

  return pairs.length === 0 ? {} : { env: Object.fromEntries(pairs) };
});

export const operationEnv = (names: readonly string[]) =>
  Effect.flatMap(LocalProcess, ({ env }) => environment(names, env, "names"));
