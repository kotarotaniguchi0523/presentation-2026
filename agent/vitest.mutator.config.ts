import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: ["tests/browser-ui.test.ts", "tests/e2e-bidirectional-poc.test.ts"],
    testTimeout: 10000,
  },
});
