import { defineConfig } from "vite-plus";

import { liveMode } from "./tests/live/mode.ts";

export default defineConfig({
  pack: {
    entry: { "clankerbox-host": "src/main.ts" },
    format: "esm",
    platform: "node",
    dts: false,
  },
  test: {
    globalSetup: liveMode === "inventory" ? [] : ["../../tools/test-guest.ts"],
    setupFiles: ["@gjermundgaraba/clankerbox-sdk/testing/equality"],
    include:
      liveMode === "inventory"
        ? ["tests/live/boat.test.ts"]
        : ["tests/**/*.test.ts"],
  },
  run: {
    tasks: {
      "test:live": {
        command: "CLANKERBOX_LIVE=1 vp test tests/live",
        cache: false,
      },
    },
  },
});
