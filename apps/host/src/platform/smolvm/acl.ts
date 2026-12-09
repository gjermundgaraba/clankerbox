import path from "node:path";

import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect } from "effect";

import { cliIn, searchPath } from "../process.ts";

// GNU ls prints '+' after the mode for alternate access methods such as POSIX ACLs:
// https://www.gnu.org/software/coreutils/manual/html_node/What-information-is-listed.html
export const firstAclHolderIn = (
  directory: string,
  listing: string
): string | undefined => {
  let listed = directory;

  for (const line of listing.split("\n")) {
    const entry = /^[-dlcbps][-rwxsStT]{9}(?<acl>\+?) /u.exec(line);

    if (entry?.groups?.["acl"] === "+") {
      return path.join(listed, line.split(/ +/u).slice(8).join(" "));
    }

    if (entry === null && line.endsWith(":")) {
      listed = line.slice(0, -1);
    }
  }

  return undefined;
};

export const firstAclHolder = Effect.map(
  cliIn({ PATH: searchPath, LC_ALL: "C" }, { detached: false }),
  ({ run }) =>
    (directory: string) =>
      Effect.flatMap(
        run(
          "ls",
          ["-lRA", "--quoting-style=literal", directory],
          `ls -lRA ${directory}`
        ),
        ({ exitCode, stdout, stderr }) =>
          exitCode === 0
            ? Effect.succeed(firstAclHolderIn(directory, stdout))
            : Effect.fail(
                new Internal({
                  message: `couldn't list ${directory} for POSIX ACLs: ls exited ${exitCode}: ${stderr.trim()}`,
                })
              )
      )
);
