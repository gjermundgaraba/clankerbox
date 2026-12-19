import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";

import { Predicate } from "effect";

const run = "0live-aaaa";
const requests: string[] = [];

const boat = createServer((request, response) => {
  const route = request.url?.split("?")[0];

  requests.push(`${request.method} ${route}`);
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      sandboxes: [],
      snapshots: [{ name: "cbx-orphan" }],
    })
  );
});

const dir = mkdtempSync(path.join(tmpdir(), "inventory-"));

try {
  const state = path.join(dir, "state");
  const file = `boat-${run}.ledger`;
  const ledger = `run ${run} elsewhere 1\ncopy cbx-orphan\n`;
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(path.join(state, file), ledger, { mode: 0o600 });

  boat.listen(0, "127.0.0.1");
  await once(boat, "listening");
  const address = boat.address();
  ok(address !== null && !Predicate.isString(address));

  const report = path.join(dir, "report.json");

  const preview = spawn(
    path.resolve("node_modules/.bin/vp"),
    ["test", "run", "tests/live", "--reporter=json", `--outputFile=${report}`],
    {
      cwd: "apps/host",
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env["PATH"],
        HOME: dir,
        BOAT_API: `http://127.0.0.1:${address.port}`,
        BOAT_API_KEY: "synthetic",
        SMOLVM_PREFIX: path.join(dir, "absent"),
        CLANKERBOX_LIVE: "1",
        CLANKERBOX_LIVE_LIST_ONLY: "1",
        CLANKERBOX_LIVE_OVER: run,
        CLANKERBOX_LIVE_LEDGERS: state,
        CLANKERBOX_LIVE_EVIDENCE: state,
      },
    }
  );

  const [, stdout] = await Promise.all([
    once(preview, "close"),
    text(preview.stdout),
  ]);

  deepStrictEqual(preview.exitCode, 0);
  execFileSync("jq", [
    "-e",
    ".numTotalTests == 1 and .numPassedTests == 1",
    report,
  ]);
  ok(stdout.includes("would delete: snapshot cbx-orphan"));
  deepStrictEqual(requests.toSorted(), [
    "GET /sandboxes",
    "GET /saved-snapshots",
  ]);
  deepStrictEqual(readdirSync(state), [file]);
  deepStrictEqual(readFileSync(path.join(state, file), "utf8"), ledger);
} finally {
  boat.close();
  rmSync(dir, { recursive: true, force: true });
}
