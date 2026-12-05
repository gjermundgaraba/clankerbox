import { Config, Option } from "effect";

export interface Job {
  readonly operation: "spawn" | "pause" | "delete";
  readonly id: string;
  readonly image: Option.Option<string>;
  readonly token: Option.Option<string>;
  readonly ampUrl: Option.Option<string>;
  readonly type: Option.Option<string>;
  readonly snapshot: Option.Option<string>;
}

const given = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.map(Option.filter((value) => value !== ""))
  );

export const job: Config.Config<Job> = Config.all({
  operation: Config.Literals(["spawn", "pause", "delete"], "ORB_OPERATION"),
  id: Config.NonEmptyString("ORB_ID"),
  image: given("ORB_IMAGE"),
  token: given("ORB_TOKEN"),
  ampUrl: given("AMP_URL"),
  type: given("ORB_TYPE"),
  snapshot: given("ORB_SNAPSHOT_ID"),
});
