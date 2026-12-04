import { defineConfig } from "vite-plus";

// `vp run eval:fast-path`: the quick-edit model comparison (tools/fast-path-eval.ts), never in CI.
export default defineConfig({
  test: {
    include: ["tools/fast-path-eval.ts"],
    testTimeout: 30 * 60_000,
    // The progress lines and the summary table are the point of the run.
    silent: false,
  },
});
