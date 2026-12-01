import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: [
      "tests/browser-ui.test.ts",
      "tests/export-browser.test.ts",
      "tests/e2e-bidirectional-poc.test.ts",
    ],
    testTimeout: 10000,
    // Solid's Node export is its SSR build, which never runs effects; UI stores are tested on the
    // client build (DOM-free at its core, so it runs under happy-dom or plain Node).
    alias: [
      {
        find: /^solid-js$/,
        replacement: `${import.meta.dirname}/node_modules/solid-js/dist/solid.js`,
      },
    ],
  },
});
