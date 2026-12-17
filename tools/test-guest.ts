import { execFileSync } from "node:child_process";

export default function setup(): void {
  if (process.env["CLANKERBOX_GUEST_PREBUILT"] !== "1") {
    execFileSync("bash", ["../apps/guest/build.sh"], {
      cwd: import.meta.dirname,
      stdio: "inherit",
    });
  }
}
