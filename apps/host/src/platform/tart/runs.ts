export interface TartRun {
  readonly pid: number;
  readonly arguments: readonly string[];
}

const processLine = /^\s*(?<pid>\d+) (?<paddedName>.{16}) (?<args>.*)$/u;

const pathEndingInTart = /(?:^|\/)tart(?= )/u;

const afterRun = (args: string, name: string, binary: string) => {
  if (args.startsWith(`${binary} run `)) {
    return args.slice(`${binary} run `.length);
  }

  if (name !== "tart") {
    return "";
  }

  const executable = pathEndingInTart.exec(args);

  const rest = executable?.input.slice(
    executable.index + executable[0].length + " ".length
  );

  if (rest?.startsWith("run ") === true) {
    return rest.slice("run ".length);
  }

  const [linkToTart = "", second] = args.split(" ");

  return second === "run" ? args.slice(`${linkToTart} run `.length) : "";
};

export const tartRuns = (
  processes: string,
  binary: string
): readonly TartRun[] =>
  processes.split("\n").flatMap((text) => {
    const {
      pid = "",
      paddedName = "",
      args = "",
    } = processLine.exec(text)?.groups ?? {};

    const rest = afterRun(args, paddedName.trimEnd(), binary)
      .split(" ")
      .filter((argument) => argument !== "");

    return rest.length === 0 ? [] : [{ pid: Number(pid), arguments: rest }];
  });

export const names = (run: TartRun, vm: string): boolean =>
  run.arguments.includes(vm);
