import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  chmod,
  exists,
  mkdir,
  read,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { running } from "@gjermundgaraba/clankerbox-server/testing";
import { Effect } from "effect";
import { expect } from "vite-plus/test";

import {
  renderSshConfig,
  withInclude,
  withoutInclude,
} from "../src/ssh-config.ts";
import { cli, writeConfig } from "./support.ts";

const mine = "Host dev.cbx\n  User developer\n";

const home = () =>
  Effect.gen(function* () {
    const { dir, url } = yield* Effect.orDie(running());
    const file = path.join(dir, ".config", "clankerbox", "config.json");

    yield* mkdir(path.join(dir, ".config", "clankerbox"));
    yield* writeConfig(path.dirname(file), url);

    return {
      dir,
      file,
      env: { HOME: dir },
      managed: path.join(dir, ".ssh", "clankerbox"),
      sshConfig: path.join(dir, ".ssh", "config"),
    };
  });

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it("renders one block for every machine, as the login user, running the clankerbox the login shell finds, since ssh runs a KnownHostsCommand only by absolute path", () => {
    const text = renderSshConfig("/bin/zsh");

    expect(text.match(/^Host /gmu)).toStrictEqual(["Host "]);
    expect(text).toContain(
      [
        "Host *.cbx",
        "  User admin",
        "  ProxyCommand clankerbox ssh-proxy %n",
        '  KnownHostsCommand /bin/zsh -c "exec clankerbox ssh-known-hosts %n %H"',
        "  UserKnownHostsFile /dev/null",
        "  GlobalKnownHostsFile /dev/null",
        "  StrictHostKeyChecking yes",
      ].join("\n")
    );
  });

  it("the include goes after everything else once, and comes out leaving the file as it was", () => {
    const included = withInclude(mine);

    expect(included).toBe(`${mine}Match all\nInclude clankerbox\n`);
    expect(withInclude(included)).toBe(included);
    expect(withoutInclude(included)).toBe(mine);
    expect(withInclude("Host x")).toBe(
      "Host x\nMatch all\nInclude clankerbox\n"
    );
    expect(withInclude("")).toBe("Match all\nInclude clankerbox\n");
  });

  it.effect(
    "a command on the default config writes ~/.ssh/clankerbox and includes it after the user's own entries, so theirs win",
    () =>
      Effect.gen(function* () {
        const { dir, env, managed, sshConfig } = yield* home();

        yield* mkdir(path.join(dir, ".ssh"));
        yield* write(sshConfig, mine);

        const { code, stderr } = yield* cli(["machines"], { env });

        expect(code).toBe(0);
        expect(stderr).not.toContain("SSH config");
        expect(yield* read(sshConfig)).toBe(
          `${mine}Match all\nInclude clankerbox\n`
        );
        expect(yield* read(managed)).toBe(renderSshConfig("/bin/sh"));
      })
  );

  it.effect(
    "the KnownHostsCommand runs through SHELL, as ssh runs the ProxyCommand",
    () =>
      Effect.gen(function* () {
        const { env, managed } = yield* home();

        yield* cli(["machines"], {
          env: { ...env, SHELL: "/opt/homebrew/bin/fish" },
        });

        expect(yield* read(managed)).toBe(
          renderSshConfig("/opt/homebrew/bin/fish")
        );
      })
  );

  it.effect(
    "a SHELL that isn't an absolute path ssh_config can take writes nothing and says so",
    () =>
      Effect.gen(function* () {
        const { env, managed, sshConfig } = yield* home();

        const { code, stderr } = yield* cli(["machines"], {
          env: { ...env, SHELL: "zsh -i" },
        });

        expect(code).toBe(0);
        expect(stderr).toContain(
          `couldn't update the SSH config: SHELL "zsh -i" isn't an absolute path`
        );
        expect(yield* exists(managed)).toBe(false);
        expect(yield* exists(sshConfig)).toBe(false);
      })
  );

  it.effect(
    "a later command with nothing to change writes nothing, so a read-only file is fine",
    () =>
      Effect.gen(function* () {
        const { env, managed, sshConfig } = yield* home();

        yield* cli(["machines"], { env });
        yield* chmod(sshConfig, 0o400);
        yield* chmod(managed, 0o400);

        const { code, stderr } = yield* cli(["machines"], { env });

        expect(code).toBe(0);
        expect(stderr).not.toContain("SSH config");
      })
  );

  it.effect("a command given --config leaves the SSH config alone", () =>
    Effect.gen(function* () {
      const { file, env, managed, sshConfig } = yield* home();

      yield* cli(["machines", "--config", file], { env });

      expect(yield* exists(managed)).toBe(false);
      expect(yield* exists(sshConfig)).toBe(false);
    })
  );

  it.effect(
    "CLANKERBOX_SSH_CONFIG=false removes the managed file and its include",
    () =>
      Effect.gen(function* () {
        const { dir, env, managed, sshConfig } = yield* home();

        yield* mkdir(path.join(dir, ".ssh"));
        yield* write(sshConfig, mine);
        yield* cli(["machines"], { env });

        const { code } = yield* cli(["machines"], {
          env: { ...env, CLANKERBOX_SSH_CONFIG: "false" },
        });

        expect(code).toBe(0);
        expect(yield* exists(managed)).toBe(false);
        expect(yield* read(sshConfig)).toBe(mine);
      })
  );
});
