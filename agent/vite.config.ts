import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import solidPlugin from "@solidjs/vite-plugin";
import { defineConfig, lazyPlugins } from "vite-plus";
import { exportViewerPlugin } from "./tools/export-viewer-plugin";

export default defineConfig(({ mode }) => ({
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    testTimeout: 20000,
    // Solid's Node export is its SSR build, which never runs effects; UI stores are tested on the
    // client build (DOM-free at its core, so it runs under happy-dom or plain Node).
    alias: [
      {
        find: /^solid-js$/,
        replacement: `${import.meta.dirname}/node_modules/solid-js/dist/solid.js`,
      },
    ],
  },
  pack: {
    entry: {
      "relay-cli": "runner/relay-cli.ts",
      "claude-bridge-cli": "runner/claude-bridge-cli.ts",
      "session-restore-cli": "runner/session-restore-cli.ts",
    },
    outDir: "dist/runner",
    format: ["esm"],
    platform: "node",
    target: "node22",
    fixedExtension: true,
    clean: true,
    dts: false,
    deps: {
      alwaysBundle: [/.*/],
      onlyBundle: ["ws", "valibot", "ingenui", "@ingenui/incremental-jsx-parser"],
    },
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  },
  plugins: lazyPlugins(() =>
    mode === "test" || process.env.VITEST
      ? []
      : [solidPlugin(), cloudflare(), exportViewerPlugin()],
  ),
  optimizeDeps: {
    exclude: ["@ui-sdk/core"],
  },
  worker: {
    format: "es",
  },
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: {
            main: resolve(import.meta.dirname, "index.html"),
            preview: resolve(import.meta.dirname, "preview.html"),
          },
        },
      },
    },
  },
  server: {
    port: 5173,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
}));
