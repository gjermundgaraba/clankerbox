import { execFileSync } from "node:child_process";

export default function setup(): void {
  if (process.env["CLANKERBOX_GUEST_PREBUILT"] !== "1") {
    execFileSync(
      "cargo",
      [
        "build",
        "--target-dir",
        "target",
        "--release",
        "--locked",
        "--example",
        "session",
      ],
      {
        cwd: new URL("../../guest/", import.meta.url),
        stdio: "inherit",
      }
    );
  }
}
