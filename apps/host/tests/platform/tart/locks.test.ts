import { Result } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { holders, readerArguments } from "../../../src/platform/tart/locks.ts";

const paths = ["/home/vms/a/config.json", "/home/vms/b/config.json"] as const;

describe("the lock reader's answer", () => {
  it("gives each path's holder, 0 for a file no run locks or one that's gone", () => {
    expect(
      holders(paths, `5001\t${paths[0]}\nnone\t${paths[1]}\nend\n`)
    ).toStrictEqual(
      Result.succeed(
        new Map([
          [paths[0], Result.succeed(5001)],
          [paths[1], Result.succeed(0)],
        ])
      )
    );
    expect(holders([], "end\n")).toStrictEqual(Result.succeed(new Map()));
  });

  it("is no answer when it's cut short, out of order or malformed", () => {
    for (const output of [
      `5001\t${paths[0]}\n`,
      `5001\t${paths[0]}\n0\t${paths[1]}\n`,
      `0\t${paths[1]}\n0\t${paths[0]}\nend\n`,
      `bad\t${paths[0]}\n0\t${paths[1]}\nend\n`,
      `0\t${paths[0]}\textra\n0\t${paths[1]}\nend\n`,
      `0\t${paths[0]}\n0\t${paths[1]}\nend\nextra`,
      `0\t${paths[0]}\nend\n`,
      "",
    ]) {
      expect(Result.isFailure(holders(paths, output))).toBe(true);
    }
  });
});

describe("the lock reader", () => {
  it("opens each file to read and asks its lock's holder with F_GETLK, taking no lock of its own", () => {
    const [flag, script = "", separator, ...files] = readerArguments(paths);

    expect([flag, separator, files]).toStrictEqual(["-e", "--", paths]);
    expect(script.match(/\bF_[A-Z]+\b|\bflock\b/gu)).toStrictEqual([
      "F_RDLCK",
      "F_GETLK",
    ]);
    expect(script.match(/open\(\$fh, '[^']*'/gu)).toStrictEqual([
      "open($fh, '<'",
    ]);
  });
});
