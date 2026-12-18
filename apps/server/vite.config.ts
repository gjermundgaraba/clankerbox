import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: { "clankerbox-server": "src/main.ts" },
    format: "esm",
    platform: "node",
    dts: false,
  },
  test: {
    globalSetup: ["../../tools/test-guest.ts", "./tests/session-guest.ts"],
    setupFiles: ["@gjermundgaraba/clankerbox-sdk/testing/equality"],
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
