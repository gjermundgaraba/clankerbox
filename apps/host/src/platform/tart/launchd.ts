import { Result } from "effect";

export type Job =
  | { readonly _tag: "running"; readonly program: readonly string[] }
  | {
      readonly _tag: "exited";
      readonly program: readonly string[];
      readonly lastExit: number | undefined;
    };

export const capturedOn = "27.2";

const runsAProcess = new Map<string, boolean>([
  ["not running", false],
  ["spawn scheduled", false],
  ["xpcproxy", true],
  ["running", true],
]);

const line = (output: string, key: string): string | undefined =>
  new RegExp(`^\\t${key} = (.+)$`, "mu").exec(output)?.[1];

const programOf = (output: string): readonly string[] | undefined =>
  /^\targuments = \{\n(?<lines>(?:\t\t.*\n)*)\t\}$/mu
    .exec(output)
    ?.groups?.["lines"]?.split("\n")
    .filter((argument) => argument !== "")
    .map((argument) => argument.slice(2));

export const parse = (output: string): Result.Result<Job, string> => {
  const state = line(output, "state");
  const program = programOf(output);

  if (state === undefined || program === undefined) {
    return Result.fail("no state or arguments this host reads");
  }

  const running = runsAProcess.get(state);

  if (running === undefined) {
    return Result.fail(`the state "${state}", which this host doesn't know`);
  }

  if (running) {
    return Result.succeed({ _tag: "running", program });
  }

  const lastExit = line(output, "last exit code");

  return Result.succeed({
    _tag: "exited",
    program,
    lastExit:
      lastExit !== undefined && /^-?\d+$/u.test(lastExit)
        ? Number(lastExit)
        : undefined,
  });
};
