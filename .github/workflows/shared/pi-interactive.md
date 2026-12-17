---
engine:
  id: pi-interactive
  # Threat detection only runs on built-in engines; claude keeps it on ANTHROPIC_API_KEY.
  detection-engine: claude
  version: "1.6.1"
  display-name: Pi Interactive (Bidirectional RPC)
  description: Pi (pi --mode rpc) wrapped with a scoped Unix-socket bridge for bidirectional IPC; the session is restored from and saved to the conversation's Durable Object by host-side steps.
  runtime-id: pi-interactive
  experimental: true
  provider:
    name: anthropic
  behaviors:
    # The key stays with AWF's api-proxy: gh-aw keeps it out of the sandbox (--exclude-env), and
    # Pi talks to the proxy with a placeholder key.
    secret-strategy: universal-llm-consumer
    supported-env-var-keys:
      - ANTHROPIC_API_KEY
    capabilities:
      tools-allowlist: true
      # Enforced by the guard extension (GH_AW_MAX_TURNS, per reply).
      max-turns: true
    mcp:
      config-path: /tmp/gh-aw/pi-agent-dir/mcp.json
      # gh-aw's own Pi converter: ${RUNNER_TEMP}/gh-aw/mcp-config/mcp-servers.json in Pi's format.
      # pi_runtime.cjs then writes Pi's mcp.json with the exposure GH_AW_PI_CONFIG names.
      config-adapter: |
        require("./convert_gateway_config_pi.cjs").main();
    manifest:
      files:
        - AGENTS.md
      path-prefixes:
        - .pi/
    network:
      defaults:
        - github.com
        - raw.githubusercontent.com
    installation:
      package-manager: npm
      package-name: "@earendil-works/pi-coding-agent"
      step-name: Install Pi CLI
      binary-name: pi
      include-node-setup: true
      # No lifecycle scripts run: Pi needs none (gh-aw's built-in Pi engine installs it the same way).
      post-install-scripts: false
      verify-command: pi --version
      verify-step-name: Verify Pi CLI installation
      docs-url: https://github.com/earendil-works/pi
    execution:
      command-name: pi
      step-name: Execute Pi Interactive (Bidirectional RPC)
      model-env-var: GH_AW_PI_MODEL
      mcp-config-env-var: GH_AW_MCP_CONFIG
      write-timestamp: true
      provider-env-mode: universal-llm-consumer
      env:
        GH_AW_PI_SESSION_DIR: /tmp/gh-aw/agent/pi-session
        GH_AW_RELAY_SOCKET: /tmp/gh-aw/relay/ipc.sock
        PI_CODING_AGENT_DIR: /tmp/gh-aw/pi-agent-dir
        # MCP tools (GitHub, safe outputs) only from codemode scripts.
        GH_AW_PI_CONFIG: '{"mcp":{"exposure":"codemode"}}'
        # What gh-aw's built-in Pi engine sets for Anthropic behind the AWF api-proxy.
        GH_AW_PI_GATEWAY_SECRET_ENV: ANTHROPIC_API_KEY
        GH_AW_PI_GATEWAY_FALLBACK_PORT: "10001"
        GH_AW_LLM_PROVIDER: anthropic
        GH_AW_PI_NATIVE_PROVIDER: anthropic
        GH_AW_PI_MODEL_FILE: /tmp/gh-aw/pi-model
        # No model catalog refresh, version check or package install: the sandbox has no route for them.
        PI_OFFLINE: "1"
    harness-script: |
      "use strict";
      const fs = require("node:fs");
      const path = require("node:path");
      const { spawnSync } = require("node:child_process");
      const actionsDir = path.join(process.env.RUNNER_TEMP || "/tmp", "gh-aw", "actions");
      const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
      const step = (label, script) => {
        const res = spawnSync(process.execPath, [path.join(actionsDir, script)], { stdio: "inherit", env: process.env });
        if (res.status !== 0) {
          process.stderr.write(`[pi-interactive] ${label} failed (${script})\n`);
          process.exit(res.status || 1);
        }
      };
      // gh-aw's Pi setup, as its built-in Pi engine runs it: models.json for the AWF gateway,
      // then settings.json and mcp.json.
      step("model setup", "pi_models_json.cjs");
      step("runtime setup", "pi_runtime.cjs");
      const promptFile = "/tmp/gh-aw/aw-prompts/prompt.txt";
      const initialPrompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
      const bridgeEntry = path.join(workspace, "agent/dist/runner/pi-bridge-cli.mjs");
      if (!fs.existsSync(bridgeEntry)) {
        process.stderr.write(`[pi-interactive] missing built bridge at ${bridgeEntry}\n`);
        process.exit(1);
      }
      const res = spawnSync(process.execPath, [bridgeEntry], {
        stdio: "inherit",
        env: {
          ...process.env,
          GH_AW_INITIAL_PROMPT: initialPrompt,
          GH_AW_PI_PROVIDER_EXTENSION: path.join(actionsDir, "pi_provider.cjs"),
        },
      });
      process.exit(res.status ?? 1);
---
