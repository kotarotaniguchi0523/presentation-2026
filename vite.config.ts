import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {
    ignorePatterns: [
      "**/dist",
      "**/node_modules",
      "**/.cloudflare",
      "**/.vitest",
      ".vite-hooks/_",
      ".github/workflows/agent.lock.yml",
      ".agents",
      "apm.lock.yaml",
      "pnpm-lock.yaml",
      "slides/deck.pdf",
      "_site",
    ],
  },
  lint: {
    plugins: ["typescript", "react"],
    categories: {
      correctness: "error",
      suspicious: "warn",
    },
    rules: {
      "react/react-in-jsx-scope": "off",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      {
        files: ["slides/**"],
        rules: {
          "react/no-unknown-property": "off",
          "react/jsx-key": "off",
          "typescript/no-unused-vars": "warn",
        },
      },
    ],
    ignorePatterns: [
      "**/dist",
      "**/node_modules",
      "**/.cloudflare",
      "**/.vitest",
      ".vite-hooks/_",
      ".github",
      ".agents",
      "_site",
      "slides/decks",
      "slides/tools",
      "tools",
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
});
