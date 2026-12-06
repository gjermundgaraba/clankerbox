import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Effect } from "effect";
import type { Command } from "effect/cli";
import { expect } from "vite-plus/test";

import { actionCommands, clankerbox } from "../src/clankerbox.ts";
import { cli } from "./support.ts";

const commandsUnder = (
  command: Command.Command.Any
): readonly Command.Command.Any[] =>
  command.subcommands.flatMap(({ commands }) =>
    commands.flatMap((sub) => [sub, ...commandsUnder(sub)])
  );

layer(NodeServices.layer)((it) => {
  it("each of the contract's actions has a command the CLI runs", () => {
    const reachable = new Set(commandsUnder(clankerbox));

    for (const command of Object.values(actionCommands)) {
      expect(reachable.has(command), command.name).toBe(true);
    }
  });

  it.effect(
    "host is no command: a host runs as clankerbox-host, and a client never reaches one",
    () =>
      Effect.gen(function* () {
        const { code, stderr } = yield* cli(["host", "--config", "x.json"]);

        expect(code).toBe(1);
        expect(stderr).toContain("host");
      })
  );
});
