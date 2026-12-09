import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch, write } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect } from "effect";
import { expect } from "vite-plus/test";

import {
  firstAclHolder,
  firstAclHolderIn,
} from "../../../src/platform/smolvm/acl.ts";

layer(NodeServices.layer)((it) => {
  it.effect(
    "the check names the first file under a directory whose mode GNU ls marks with an ACL, and none for a directory without one",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;

        yield* write(path.join(dir, "a file"), "");

        expect(yield* (yield* firstAclHolder)(dir)).toBeUndefined();

        const rootfs = "/opt/smolvm/1.37.7/.local/share/smolvm/agent-rootfs";

        const listing = [
          `${rootfs}:`,
          "total 8",
          "drwxr-xr-x  6 root root 4096 Nov 10 15:59 etc",
          "-rw-r--r--  1 root root    0 Nov 10 15:59 named:",
          "",
          `${rootfs}/etc:`,
          "total 4",
          "-rw-r--r--  1 root root   10 Nov 10 15:59 host name",
          "-rw-r--r--+ 1 root root    0 Nov 10 15:59 also:",
          "-rw-r--r--+ 1 root root   10 Nov 10 15:59 my file",
          "drwxr-xr-x+ 2 root root 4096 Nov 10 15:59 later",
        ].join("\n");

        expect(firstAclHolderIn(rootfs, listing)).toBe(`${rootfs}/etc/also:`);
      })
  );
});
