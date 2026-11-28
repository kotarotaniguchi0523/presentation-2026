import { defineConfig } from "@mizchi/mutator";

export default defineConfig({
  include: ["runner/redact.ts", "src/slides/fence-splitter.ts", "src/worker/auth.ts"],
  vitestConfig: "vitest.mutator.config.ts",
  concurrency: 2,
  reporters: ["text", "json"],
  reportDir: ".mutator/report",
  typecheck: "auto",
  thresholds: {
    high: 80,
    low: 60,
    break: 75,
  },
});
