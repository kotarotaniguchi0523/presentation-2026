---
engine:
  id: claude-interactive
  detection-engine: copilot
  version: "2.1.332"
  display-name: Claude Code Interactive (Bidirectional Streaming)
  description: Claude Code CLI wrapped with a scoped Unix-socket bridge for bidirectional stream-json IPC and artifact-backed durable session continuation.
  runtime-id: claude-interactive
  experimental: true
  provider:
    name: anthropic
  behaviors:
    secret-strategy: universal-llm-consumer
    supported-env-var-keys:
      - ANTHROPIC_API_KEY
    capabilities:
      tools-allowlist: true
      web-fetch-fallback: true
      max-turns: true
    mcp:
      config-path: /tmp/gh-aw/claude-interactive-mcp.json
      config-adapter: |
        const { normalizeGatewayEntry, runGatewayConversion, addWebFetchMCPServer } = require("./convert_gateway_config_shared.cjs");
        runGatewayConversion({
          format: "Claude",
          engine: "Claude Interactive",
          outputPath: "/tmp/gh-aw/claude-interactive-mcp.json",
          transformServer: (_name, entry, urlPrefix) =>
            normalizeGatewayEntry(entry, urlPrefix, transformed => {
              transformed.type = "http";
              delete transformed.tools;
            }),
          serialize: servers => {
            addWebFetchMCPServer(servers, config => ({ ...config, type: "stdio" }));
            return JSON.stringify({ mcpServers: servers }, null, 2);
          },
        });
    manifest:
      files:
        - CLAUDE.md
        - AGENTS.md
      path-prefixes:
        - .claude/
    network:
      defaults:
        - api.anthropic.com
        - github.com
        - raw.githubusercontent.com
      provider-domains:
        anthropic: api.anthropic.com
        copilot: api.githubcopilot.com
    installation:
      package-manager: npm
      package-name: "@anthropic-ai/claude-code"
      step-name: Install Claude Code CLI
      binary-name: claude
      include-node-setup: true
      post-install-scripts: true
      verify-command: claude --version
      verify-step-name: Verify Claude Code CLI installation
      docs-url: https://code.claude.com/docs/en/cli-reference
    execution:
      command-name: claude
      args:
        - --print
        - --output-format
        - stream-json
        - --include-partial-messages
        - --verbose
        - --permission-mode
        - dontAsk
      step-name: Execute Claude Code Interactive
      model-env-var: ANTHROPIC_MODEL
      mcp-config-env-var: GH_AW_MCP_CONFIG
      write-timestamp: true
      provider-env-mode: universal-llm-consumer
      env:
        CLAUDE_CONFIG_DIR: /tmp/gh-aw/agent/durable-sessions/claude
        DISABLE_TELEMETRY: "1"
        DISABLE_ERROR_REPORTING: "1"
        CLAUDE_CODE_DISABLE_FAST_MODE: "1"
    durable:
      files:
        - /tmp/gh-aw/agent/durable-sessions/claude/session.json
        - /tmp/gh-aw/agent/durable-sessions/claude/projects
        - /tmp/gh-aw/agent/durable-sessions/claude/tasks
        - /tmp/gh-aw/agent/durable-sessions/claude/todos
      execution:
        command-name: claude
        step-name: Execute Claude Code Interactive (Durable Bidirectional)
        model-env-var: ANTHROPIC_MODEL
        mcp-config-env-var: GH_AW_MCP_CONFIG
        write-timestamp: true
        provider-env-mode: universal-llm-consumer
        env:
          CLAUDE_CONFIG_DIR: /tmp/gh-aw/agent/durable-sessions/claude
          GH_AW_RELAY_SOCKET: /tmp/gh-aw/relay/ipc.sock
          DISABLE_TELEMETRY: "1"
          DISABLE_ERROR_REPORTING: "1"
          CLAUDE_CODE_DISABLE_FAST_MODE: "1"
      harness-script: |
        "use strict";
        const fs = require("node:fs");
        const path = require("node:path");
        const { spawnSync } = require("node:child_process");
        const promptFile = "/tmp/gh-aw/aw-prompts/prompt.txt";
        const initialPrompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
        const bridgeEntry = path.join(process.env.GITHUB_WORKSPACE || process.cwd(), "agent/dist/runner/claude-bridge-cli.mjs");
        if (!fs.existsSync(bridgeEntry)) {
          process.stderr.write(`[claude-interactive] missing built bridge at ${bridgeEntry}\n`);
          process.exit(1);
        }
        const res = spawnSync(process.execPath, [bridgeEntry], {
          stdio: "inherit",
          env: {
            ...process.env,
            GH_AW_INITIAL_PROMPT: initialPrompt,
          },
        });
        process.exit(res.status ?? 1);
---
