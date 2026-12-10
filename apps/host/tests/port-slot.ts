import { once } from "node:events";
import { createServer } from "node:net";
import type { Server } from "node:net";

import type { PortRange } from "../src/settings.ts";

export const slotsFrom = 11_000;

export const slotsTo = 32_000;

export const slotSize = 250;

export const claimOffset = slotSize - 1;

export const planeRange = 20;

const listening = async (port: number): Promise<Server | undefined> => {
  const server = createServer((socket) => {
    socket.destroy();
  });

  server.listen({ host: "127.0.0.1", port, exclusive: true });

  try {
    await once(server, "listening");

    return server;
  } catch {
    return undefined;
  }
};

const closed = async (server: Server) => {
  server.close();
  await once(server, "close");
};

const slotUnheld = async (first: number) => {
  for (let port = first; port < first + claimOffset; port += 1) {
    const probe = await listening(port);

    if (probe === undefined) {
      return false;
    }

    await closed(probe);
  }

  return true;
};

export const claimSlot = async () => {
  for (let first = slotsFrom; first + slotSize <= slotsTo; first += slotSize) {
    const claim = await listening(first + claimOffset);

    if (claim !== undefined && !(await slotUnheld(first))) {
      await closed(claim);
    } else if (claim !== undefined) {
      claim.unref();

      return {
        first,
        release: async () => {
          claim.close();
          await once(claim, "close");
        },
      };
    }
  }

  throw new Error(
    `every slot of test ports from ${slotsFrom} to ${slotsTo} is claimed: a process listens on each one's port ${claimOffset} past its first`
  );
};

export const fileSlot = await claimSlot();

const inSlot = (offset: number, size = 10): PortRange => ({
  first: fileSlot.first + offset,
  last: fileSlot.first + offset + size - 1,
});

export const suitePorts = {
  shared: { first: 10_000, last: 10_099 },
  tailnet: inSlot(0),
  routes: inSlot(10),
  host: inSlot(20),
  smolCloud: inSlot(30),
  operations: inSlot(40),
  tart: inSlot(50),
  liveSmolCloud: inSlot(60),
  liveSmolvm: inSlot(230),
  journal: inSlot(70),
  serverMachines: inSlot(80),
  reach: inSlot(90),
  planes: inSlot(100, 4 * planeRange),
  rented: inSlot(180),
  published: inSlot(190),
} as const satisfies Readonly<Record<string, PortRange>>;
