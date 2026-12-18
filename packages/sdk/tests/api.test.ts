import * as Action from "@gjermundgaraba/effect-actions/Action";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  Http,
  Invalid,
  PublicKeys,
  version,
  versionHeader,
} from "../src/index.ts";
import { operatorKey } from "./keys.ts";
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

  it("a snapshot build refused for its setup doesn't carry the script in its message", async () => {
    const marker = "setup-text-marker";

    const answer = await post("createSnapshot", {
      name: "web",
      source: { type: "snapshot", name: "parent" },
      cpu: 2,
      memoryMiB: 1024,
      diskGiB: 20,
      setup: { timeoutSeconds: 0, script: `#!/bin/sh\necho ${marker}\n` },
    });

    expect(answer.status).toBe(400);
    expect(answer.body).not.toContain(marker);
  });

  const decodeKeys = Schema.decodeUnknownExit(PublicKeys);

  it.each([
    ["an ed25519", operatorKey],
    ["an RSA", "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQExample me@laptop"],
    [
      "an ecdsa-sha2-nistp256",
      "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYExample=",
    ],
    [
      "a hardware sk-ssh-ed25519@openssh.com",
      "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tExample== yubikey",
    ],
    [
      "a hardware sk-ecdsa-sha2-nistp256@openssh.com",
      "sk-ecdsa-sha2-nistp256@openssh.com AAAAInNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20Example",
    ],
    [
      "an ssh-ed25519-cert-v01@openssh.com certificate",
      "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29tExample me",
    ],
    [
      "an ecdsa-sha2-nistp256-cert-v01@openssh.com certificate",
      "ecdsa-sha2-nistp256-cert-v01@openssh.com AAAAKGVjZHNhLXNoYTItbmlzdHAyNTYtY2VydC12MDFAb3BlbnNzaC5jb20Example",
    ],
  ] as const)(
    "authorized keys take %s public key, as a .pub file holds it",
    (_kind, key) => {
      expect(decodeKeys(`${key}\n`)._tag).toBe("Success");
    }
  );

  it("authorized keys take blank lines, so two .pub files concatenated are one value", () => {
    const rsa = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQExample me@laptop";

    expect(decodeKeys(`${operatorKey}\n\n${rsa}\n\n`)._tag).toBe("Success");
    expect(decodeKeys(`${operatorKey}\n${rsa}`)._tag).toBe("Success");
  });

  it.each([
    [
      "an OpenSSH private key",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----\n",
    ],
    [
      "a PEM private key",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n",
    ],
    [
      "a PuTTY key",
      "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\nAAAAIExample\n",
    ],
    ["a .netrc", "machine example.com login me password hunter2\n"],
    ["a key line with authorized_keys options", `restrict ${operatorKey}\n`],
    [
      "a public key followed by anything else",
      `${operatorKey}\nmachine example.com login me\n`,
    ],
    ["an empty file", ""],
    ["blank lines alone", "\n \n"],
  ] as const)("authorized keys refuse %s", (_what, text) => {
    expect(decodeKeys(text)._tag).toBe("Failure");
  });
});
