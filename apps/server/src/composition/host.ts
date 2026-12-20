import { Console, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { loadStateDir } from "./config.ts";
import { update } from "./membership.ts";
import type { Edit } from "./membership.ts";

const change = (file: string, edit: Edit) =>
  Effect.gen(function* () {
    const stateDir = yield* loadStateDir(file);
    yield* update(stateDir, edit);
    yield* Console.log(
      `Saved ${stateDir}/hosts. Check the running fleet with clankerbox hosts.`
    );
  }).pipe(Effect.catch((error) => Effect.die(error.message)));

const config = Flag.String("config").pipe(
  Flag.withDescription("The control plane config file.")
);

const id = Argument.String("id");

const verifier = Argument.String("verifier").pipe(
  Argument.withDescription("Full SHA-256 fingerprint shown on the host.")
);

const binding = <A extends "approve" | "restore">(
  action: A,
  description: string
) =>
  Command.make(action, { config, id, verifier }, ({ config: file, ...input }) =>
    change(file, { action, ...input })
  ).pipe(Command.withDescription(description));

const status = <A extends "revoke" | "drain" | "resume">(
  action: A,
  description: string
) =>
  Command.make(action, { config, id }, ({ config: file, ...input }) =>
    change(file, { action, ...input })
  ).pipe(Command.withDescription(description));

export const host = Command.make("host").pipe(
  Command.withDescription("Manage approved hosts locally."),
  Command.withSubcommands([
    binding(
      "approve",
      "Trust this host to receive workloads and secrets. Verify the fingerprint first."
    ),
    status("drain", "Exclude the host from new base builds only."),
    status("resume", "Allow new base builds again."),
    Command.make(
      "reorder",
      { config, ids: id.pipe(Argument.variadic()) },
      ({ config: file, ids }) => change(file, { action: "reorder", ids })
    ).pipe(
      Command.withDescription("Set placement order for all non-revoked hosts.")
    ),
    status(
      "revoke",
      "Cut access without removing the host's machines or snapshots."
    ),
    binding(
      "restore",
      "Restore the original host with the same state and credential, draining."
    ),
  ])
);
