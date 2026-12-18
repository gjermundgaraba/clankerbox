import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: { clankerbox: "src/main.ts" },
    format: "esm",
    platform: "node",
    dts: false,
    deps: {
      onlyBundle: [
        "effect",
        "@effect/platform-node",
        "@effect/platform-node-shared",
        "@gjermundgaraba/clankermux",
        "@gjermundgaraba/effect-actions",
      ],
    },
    minify: true,
    outputOptions: { codeSplitting: false },
  },
  test: {
    globalSetup: "../../tools/test-guest.ts",
    setupFiles: ["@gjermundgaraba/clankerbox-sdk/testing/equality"],
    include: ["tests/**/*.test.ts"],
  },
});
