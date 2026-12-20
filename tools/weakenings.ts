import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { Schema } from "effect";

interface Weakening {
  readonly what: string;
  readonly file: string;
  readonly edits: ReadonlyArray<readonly [from: string, to: string]>;
  readonly package: string;
  readonly test: string;
  readonly by: string;
}

const callers = "packages/serving/src/callers.ts";
const setup = "packages/sdk/src/setup.ts";
const resources = "packages/sdk/src/resources.ts";

const minting = (random: string) =>
  `const token = \`\${tokenPrefix[kind]}\${${random}}\`;`;

const hashed = 'createHash("sha256").update(token, "utf8")';

const compare =
  "if (timingSafeEqual(presented, caller.hash) && found === undefined) {";

const comparing = (what: string, test: string, by: string): Weakening => ({
  what,
  file: callers,
  edits: [[compare, `if ((${test}) && found === undefined) {`]],
  package: "packages/serving",
  test: "tests/callers.test.ts",
  by,
});

const sum = (bytes: string) => `${bytes}.reduce((a, b) => a + b, 0)`;

const bits = (bytes: string) =>
  `${bytes}.reduce((a, b) => a + b.toString(2).replaceAll("0", "").length, 0)`;

const weakenings: readonly Weakening[] = [
  {
    what: "join with a caller token matching the host verifier",
    file: "apps/server/src/composition/authority.ts",
    edits: [
      [
        'secretKind(value) !== "host" || current() === undefined',
        "current() === undefined",
      ],
    ],
    package: "apps/server",
    test: "tests/composition/authority.test.ts",
    by: "a caller token cannot join even with its own verifier",
  },
  {
    what: "keep an old connection through revoke and immediate restore",
    file: "apps/server/src/composition/authority.ts",
    edits: [[" || known.get(id)?.generation !== binding.generation", ""]],
    package: "apps/server",
    test: "tests/composition/authority.test.ts",
    by: "live host approval checks the right credential",
  },
  comparing(
    "compares only the first 4 bytes",
    "timingSafeEqual(presented.subarray(0, 4), caller.hash.subarray(0, 4))",
    "in any one bit"
  ),
  comparing(
    "skips byte 16",
    "timingSafeEqual(Buffer.concat([presented.subarray(0, 16), presented.subarray(17)]), Buffer.concat([caller.hash.subarray(0, 16), caller.hash.subarray(17)]))",
    "in any one bit"
  ),
  comparing(
    "compares only bytes 0 and 31",
    "presented[0] === caller.hash[0] && presented[31] === caller.hash[31]",
    "in any one bit"
  ),
  comparing(
    "compares only the last 4 bytes",
    "timingSafeEqual(presented.subarray(28), caller.hash.subarray(28))",
    "in any one bit"
  ),
  comparing(
    "compares bytes 0-30 and the low bit of 31",
    "timingSafeEqual(presented.subarray(0, 31), caller.hash.subarray(0, 31)) && ((presented[31] ?? 0) & 1) === ((caller.hash[31] ?? 0) & 1)",
    "in any one bit"
  ),
  comparing(
    "compares the bytes' sums",
    `${sum("presented")} === ${sum("caller.hash")}`,
    "has the token's byte sum"
  ),
  comparing(
    "compares the bits set",
    `${bits("presented")} === ${bits("caller.hash")}`,
    "in another order"
  ),
  comparing(
    "compares the bytes in any order",
    "Buffer.from([...presented].toSorted()).equals(Buffer.from([...caller.hash].toSorted()))",
    "in another order"
  ),
  comparing(
    "checks the caller prefix, then compares only 4 bytes",
    'token.startsWith("cbx_") ? timingSafeEqual(presented.subarray(0, 4), caller.hash.subarray(0, 4)) : timingSafeEqual(presented, caller.hash)',
    "in any one bit"
  ),
  comparing(
    "checks the host prefix, then compares only 4 bytes",
    'token.startsWith("cbxj_") ? timingSafeEqual(presented.subarray(0, 4), caller.hash.subarray(0, 4)) : timingSafeEqual(presented, caller.hash)',
    "in any one bit"
  ),
  {
    what: "takes any prefixed token without comparing",
    file: callers,
    edits: [
      [
        compare,
        'if ((token.startsWith("cbx") || timingSafeEqual(presented, caller.hash)) && found === undefined) {',
      ],
    ],
    package: "apps/server",
    test: "tests/composition/routes.test.ts",
    by: "with tokens, every action refuses",
  },
  {
    what: "hashes only a token's first 36 characters",
    file: callers,
    edits: [
      [hashed, 'createHash("sha256").update(token.slice(0, 36), "utf8")'],
    ],
    package: "packages/serving",
    test: "tests/callers.test.ts",
    by: "differs from its own in any one character",
  },
  {
    what: "hashes a token without its prefix",
    file: callers,
    edits: [
      [
        hashed,
        'createHash("sha256").update(token.replace(/^cbxj?_/u, ""), "utf8")',
      ],
    ],
    package: "packages/serving",
    test: "tests/callers.test.ts",
    by: "differs from its own in any one character",
  },
  {
    what: "a token file may hold either hop's token",
    file: setup,
    edits: [
      [
        'if (held !== "caller") {',
        'if (held !== "caller" && held !== "host") {',
      ],
    ],
    package: "apps/cli",
    test: "tests/config.test.ts",
    by: "a host's token or a token without its prefix",
  },
  {
    what: "a SHA-256 passes as a caller's name",
    file: resources,
    edits: [
      [
        "if (held !== undefined) {",
        'if (held !== undefined && held !== "hash") {',
      ],
    ],
    package: "apps/server",
    test: "tests/composition/token.test.ts",
    by: "a SHA-256 or token given as a name",
  },
  {
    what: "a minted token holds 16 random bits",
    file: callers,
    edits: [
      [
        minting('randomBytes(32).toString("hex")'),
        minting('randomBytes(2).toString("hex").repeat(16)'),
      ],
    ],
    package: "packages/serving",
    test: "tests/callers.test.ts",
    by: "mints its hop's prefix and 64 hex digits",
  },
  {
    what: "a minted token is 16 bytes",
    file: callers,
    edits: [
      [
        minting('randomBytes(32).toString("hex")'),
        minting('randomBytes(16).toString("hex")'),
      ],
    ],
    package: "packages/serving",
    test: "tests/callers.test.ts",
    by: "mints its hop's prefix and 64 hex digits",
  },
];

const checkout = path.resolve(process.argv[2] ?? ".");
const survived: string[] = [];
let interrupted = false;

const listed = spawnSync(
  "git",
  [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--deduplicate",
  ],
  { cwd: checkout, encoding: "utf8" }
);

if (listed.error !== undefined || listed.status !== 0) {
  console.error(
    `couldn't list the checkout's files to copy: ${listed.error?.message ?? listed.stderr.trim()}`
  );
  process.exit(1);
}

const copy = mkdtempSync(path.join(tmpdir(), "clankerbox-weakenings-"));

process.on("exit", () => {
  rmSync(copy, { recursive: true, force: true });
});

process.on("SIGINT", () => {
  interrupted = true;
});

process.on("SIGTERM", () => {
  interrupted = true;
});

for (const name of listed.stdout.split("\0")) {
  const from = path.join(checkout, name);
  const to = path.join(copy, name);
  const found = lstatSync(from, { throwIfNoEntry: false });

  if (name !== "" && found !== undefined) {
    mkdirSync(path.dirname(to), { recursive: true });

    if (found.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), to);
    } else {
      copyFileSync(from, to);
    }
  }
}

const installed = spawnSync(
  "vp",
  ["install", "--frozen-lockfile", "--offline"],
  { cwd: copy, encoding: "utf8" }
);

if (installed.error !== undefined || installed.status !== 0) {
  console.error(`${installed.stdout ?? ""}${installed.stderr ?? ""}`);
  console.error(
    `couldn't install the copy's dependencies from the store, which a vp install in the checkout fills: ${installed.error?.message ?? `exit ${installed.status ?? installed.signal}`}`
  );
  process.exit(1);
}

const Report = Schema.fromJsonString(
  Schema.Struct({
    testResults: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        message: Schema.String,
        assertionResults: Schema.Array(
          Schema.Struct({
            fullName: Schema.String,
            status: Schema.String,
            failureMessages: Schema.optionalKey(
              Schema.Array(Schema.NullOr(Schema.String))
            ),
          })
        ),
      })
    ),
  })
);

const reported = path.join(copy, "weakenings-report.json");

const vpTest = (pkg: string, test: string, ...options: string[]) => {
  rmSync(reported, { force: true });

  const run = spawnSync(
    "vp",
    [
      "test",
      test,
      ...options,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reported}`,
    ],
    { cwd: path.join(copy, pkg), encoding: "utf8" }
  );

  const report = existsSync(reported)
    ? Schema.decodeSync(Report)(readFileSync(reported, "utf8"))
    : { testResults: [] };

  const results = report.testResults.flatMap((file) => file.assertionResults);

  return {
    run,
    failed: results.filter(({ status }) => status === "failed"),
    passed: results
      .filter(({ status }) => status === "passed")
      .map(({ fullName }) => fullName),
    files: report.testResults
      .filter(({ message }) => message !== "")
      .map(({ name, message }) => `${name}: ${message}`),
  };
};

for (const { package: pkg, test } of new Map(
  weakenings.map((w) => [`${w.package}/${w.test}`, w])
).values()) {
  const names = [
    ...new Set(
      weakenings.flatMap((w) =>
        w.package === pkg && w.test === test ? [w.by] : []
      )
    ),
  ];

  const { run, passed } = vpTest(
    pkg,
    test,
    `--testNamePattern=${names.map((name) => RegExp.escape(name)).join("|")}`
  );

  const unpassed = names.filter(
    (name) => !passed.some((fullName) => fullName.includes(name))
  );

  const problems = [
    ...(run.error === undefined && run.status === 0
      ? []
      : [run.error?.message ?? `exit ${run.status ?? run.signal}`]),
    ...(unpassed.length > 0 ? [`none passed for ${unpassed.join("; ")}`] : []),
  ];

  if (problems.length > 0) {
    console.error(`${run.stdout ?? ""}${run.stderr ?? ""}`);
    console.error(
      `${pkg}/${test} doesn't pass the tests its weakenings name on this checkout, so they can't be judged by them: ${problems.join("; ")}`
    );
    process.exit(1);
  }
}

for (const weakening of weakenings) {
  await setImmediate();

  if (interrupted) {
    survived.push("interrupted: the rest weren't run");
    break;
  }

  const file = path.join(copy, weakening.file);
  const original = readFileSync(file, "utf8");

  const lost = weakening.edits.find(
    ([from]) => original.split(from).length !== 2
  );

  if (lost !== undefined) {
    survived.push(
      `${weakening.what}: ${lost[0]} is no longer once in ${weakening.file}`
    );
    continue;
  }

  let planted = original;

  for (const [from, to] of weakening.edits) {
    planted = planted.replace(from, to);
  }

  writeFileSync(file, planted);

  const { run, failed, files } = vpTest(weakening.package, weakening.test);

  const refused =
    run.error === undefined &&
    run.status === 1 &&
    files.length === 0 &&
    failed.some(
      ({ fullName, failureMessages }) =>
        fullName.includes(weakening.by) &&
        failureMessages?.[0]?.startsWith("AssertionError:") === true
    );

  const passed = run.error === undefined && run.status === 0;

  let verdict = "BROKEN ";

  if (refused) {
    verdict = "refused";
  } else if (passed) {
    verdict = "PASSED ";
  }

  console.log(`${verdict}  ${weakening.what}`);

  for (const { fullName } of failed) {
    console.log(`           by ${fullName}`);
  }

  if (!refused && !passed) {
    console.log(
      `${run.stdout ?? ""}${run.stderr ?? ""}`.split("\n").slice(-40).join("\n")
    );
  }

  if (passed) {
    survived.push(weakening.what);
  } else if (!refused) {
    survived.push(
      `${weakening.what}: its run ended without "${weakening.by}" failing on an assertion, so it proves nothing (${run.error?.message ?? `exit ${run.status ?? run.signal}`}${files.length > 0 ? `; ${files.join("; ")}` : ""})`
    );
  }

  writeFileSync(file, original);
}

if (survived.length > 0) {
  console.error(`weakenings no test refuses:\n${survived.join("\n")}`);
  process.exitCode = 1;
}
