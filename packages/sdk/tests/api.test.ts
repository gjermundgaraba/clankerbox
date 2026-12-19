import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  Http,
  Invalid,
  IpAddress,
  OperationEnv,
  version,
  versionHeader,
} from "../src/index.ts";
import { stubServer } from "./stub-server.ts";
import type { StubServer } from "./stub-server.ts";

let server: StubServer | undefined;

const decodeInvalidInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(Action.InvalidInput)
);

const post = async (path: string, body: Schema.Json, stub = stubServer()) => {
  server = stub;

  const response = await server.handler(
    new Request(`http://cbx.test/api/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", [versionHeader]: version },
      body: JSON.stringify(body),
    })
  );

  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    body: await response.text(),
  };
};

const create = {
  requestId: "create",
  snapshot: "web",
  cpu: 2,
  memoryMiB: 1024,
  diskGiB: 20,
};

describe("api", () => {
  afterEach(async () => {
    await server?.dispose();
    server = undefined;
  });

  it("every action declares Invalid, which a server's version check answers before any handler", () => {
    expect(
      Http.actions
        .filter((action) => !action.error.includes(Invalid))
        .map(({ name }) => name)
    ).toStrictEqual([]);
  });

  it("a refusal that recorded and sent nothing is the built-in Unavailable: 503, Retry-After and a message alone", async () => {
    const stub = stubServer({
      refuse: {
        createMachine: new Action.Unavailable({ message: "no host answered" }),
      },
    });

    await expect(post("createMachine", create, stub)).resolves.toStrictEqual({
      status: 503,
      retryAfter: "1",
      body: JSON.stringify({
        _tag: "Unavailable",
        message: "no host answered",
      }),
    });
  });

  it("an undeclared field is refused with InvalidInput, before the handler runs", async () => {
    const { status, body } = await post("createMachine", {
      ...create,
      host: "chosen",
    });

    expect(status).toBe(400);
    expect(decodeInvalidInput(body)).toBeInstanceOf(Action.InvalidInput);
    expect(server?.calls).toStrictEqual([]);
  });

  it("the reads refuse undeclared fields with InvalidInput", async () => {
    for (const [path, body] of [
      ["getMachine", { id: "dev", extra: 1 }],
      ["getOperation", { id: "op-1", extra: 1 }],
      ["getSnapshot", { id: "web", extra: 1 }],
      ["getHooks", { id: "api", extra: 1 }],
      ["listHosts", { extra: 1 }],
      ["getCapacity", { extra: 1 }],
    ] as const) {
      const answer = await post(path, body);

      expect(answer.status, path).toBe(400);
      expect(decodeInvalidInput(answer.body), path).toBeInstanceOf(
        Action.InvalidInput
      );
      await server?.dispose();
    }
  });

  it("malformed names, client-chosen machine IDs and missing or invalid resources are refused with InvalidInput", async () => {
    for (const [path, body] of [
      ["getMachine", { id: "linux_dev" }],
      ["createMachine", { ...create, id: "dev" }],
      ["createMachine", { ...create, snapshot: "a".repeat(63) }],
      ["createMachine", { ...create, cpu: 0 }],
      ["createMachine", { ...create, hooks: "bad_name" }],
      ["resizeMachine", { id: "dev" }],
    ] as const) {
      const answer = await post(path, body);

      expect(answer.status, path).toBe(400);
      expect(decodeInvalidInput(answer.body), path).toBeInstanceOf(
        Action.InvalidInput
      );
      await server?.dispose();
    }
  });

  it("saveHooks bounds each guest options frame in UTF-8 JSON and requires a positive whole timeout", async () => {
    const stub = stubServer();
    const save = { name: "api", requestId: "edit" };
    const prefix = "é\n";

    const overhead = Buffer.byteLength(
      JSON.stringify({ argv: ["run", prefix] })
    );

    const limit = prefix + "x".repeat(4_194_304 - overhead);

    const start = {
      argv: ["run", limit],
      timeoutSeconds: Number.MAX_SAFE_INTEGER,
    };

    const ready = { argv: ["check", ""], timeoutSeconds: 1 };

    const accepted = await post("saveHooks", { ...save, start, ready }, stub);

    expect(accepted.status).toBe(200);

    for (const command of [
      { ...start, argv: ["run", `${limit}x`] },
      { argv: [], timeoutSeconds: 1 },
      { argv: ["", "bad"], timeoutSeconds: 1 },
      { argv: ["run", "bad\0"], timeoutSeconds: 1 },
      { argv: ["run", "\uD800"], timeoutSeconds: 1 },
      { argv: ["run"] },
      { ...ready, timeoutSeconds: 0 },
      { ...ready, timeoutSeconds: 1.5 },
      { ...ready, timeoutSeconds: Number.MAX_SAFE_INTEGER + 1 },
      { ...ready, env: { key: "rejected-value" } },
    ]) {
      const answer = await post("saveHooks", { ...save, start: command }, stub);

      expect(answer.status).toBe(400);
      expect(decodeInvalidInput(answer.body).message).toContain("start");
      expect(answer.body).not.toContain("rejected-value");
    }
  });

  it("bad script and environment inputs are refused without their values on the wire", async () => {
    const marker = "private-input";
    expect(Schema.is(OperationEnv)(new Map([["TOKEN", marker]]))).toBe(false);

    const stub = stubServer();

    const request = {
      requestId: "build",
      name: "web",
      source: { type: "snapshot", name: "parent" },
      cpu: 2,
      memoryMiB: 1024,
      diskGiB: 20,
    };

    for (const input of [
      { setup: { script: marker } },
      { build: { script: marker, timeoutSeconds: 0 } },
      { beforeSnapshot: { script: marker, timeoutSeconds: 0.5 } },
      {
        build: { script: marker, timeoutSeconds: Number.MAX_SAFE_INTEGER + 1 },
      },
      { build: { script: { "file.sh": marker } } },
      { beforeSnapshot: { script: `${marker}\uD800` } },
      { env: { CLANKERBOX_EXEC: marker } },
      { env: { CLANKERBOX_ROOT: marker } },
      { env: { "9BAD": marker } },
      { env: { [`TOKEN=${marker}`]: null } },
      { env: { TOKEN: `${marker}\0` } },
      { env: { TOKEN: `${marker}\uD800` } },
      { env: { TOKEN: [marker] } },
    ] as const) {
      const answer = await post(
        "createSnapshot",
        { ...request, ...input },
        stub
      );

      expect(answer.status).toBe(400);
      expect(answer.body).not.toContain(marker);
    }

    const env = { CLANKERMUX_SOCKET: marker };
    const machine = { id: "dev", requestId: "startup", env };

    for (const [path, body] of [
      ["createMachine", { ...create, env }],
      ["startMachine", machine],
      ["retryMachine", machine],
      ["resizeMachine", { ...machine, cpu: 2, memoryMiB: 1024, diskGiB: 20 }],
    ] as const) {
      const answer = await post(path, body, stub);
      expect(answer.status, path).toBe(400);
      expect(answer.body).not.toContain(marker);
    }

    expect(stub.calls).toStrictEqual([]);
  });

  it("an IP address accepts bare IPv4 and IPv6 literals, not hostnames", () => {
    const isAddress = Schema.is(IpAddress);

    for (const address of ["100.64.0.7", "fd7a:115c:a1e0::7", "::1"]) {
      expect(isAddress(address), address).toBe(true);
    }

    for (const address of ["example.com", "localhost", "100.64.0.7 ", ""]) {
      expect(isAddress(address), address).toBe(false);
    }
  });
});
