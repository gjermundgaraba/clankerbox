import { defineConfig } from "vite-plus";

import fmt from "./oxfmt.config.ts";
import lint from "./oxlint.config.ts";

export default defineConfig({
  fmt,
  lint,
  run: { cache: true },
  test: { globalSetup: "./tools/test-guest.ts" },
  staged: { "*": "vp check --fix" },
});
