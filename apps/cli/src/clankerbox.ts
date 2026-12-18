import { version } from "@gjermundgaraba/clankerbox-sdk";
import type { actionsByName } from "@gjermundgaraba/clankerbox-sdk";
import { Command } from "effect/cli";

import { file } from "./files.ts";
import { forward } from "./forward.ts";
import { capacity, hosts } from "./hosts.ts";
import {
  create,
  deleteMachine,
  getMachine,
  machines,
  resize,
  start,
  stop,
} from "./machines/commands.ts";
import { exec } from "./machines/exec.ts";
import { terminal } from "./machines/terminal.ts";
import { operation, lookupRequest, getOperation } from "./operations.ts";
import {
  createSnapshot,
  deleteSnapshot,
  getSnapshot,
  listSnapshots,
  snapshot,
} from "./snapshots.ts";
import { ssh, sshKnownHosts, sshProxy } from "./ssh.ts";

export const actionCommands = {
  listMachines: machines,
  getMachine,
  createMachine: create,
  startMachine: start,
  stopMachine: stop,
  resizeMachine: resize,
  deleteMachine,
  createSnapshot,
  getOperation,
  lookupRequest,
  listSnapshots,
  getSnapshot,
  deleteSnapshot,
  listHosts: hosts,
  getCapacity: capacity,
} satisfies Record<keyof typeof actionsByName, Command.Command.Any>;

export const clankerbox = Command.make("clankerbox").pipe(
  Command.withDescription("Run machines for coding agents."),
  Command.withSubcommands([
    hosts,
    capacity,
    machines,
    getMachine,
    operation,
    snapshot,
    create,
    start,
    stop,
    resize,
    deleteMachine,
    exec,
    terminal,
    file,
    forward,
    ssh,
    sshProxy,
    sshKnownHosts,
  ])
);

export const dispatch = Command.runWith(clankerbox, { version });

export const main = Command.run(clankerbox, { version });
