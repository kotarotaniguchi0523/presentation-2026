import fs from "node:fs";
import { runClaudeBridge } from "./claude-bridge";

const DEFAULT_ALLOWED_TOOLS = "Read,Glob,Grep,mcp__github__*,mcp__safeoutputs__*";
const DEFAULT_DISALLOWED_TOOLS = "Write,Edit,NotebookEdit,Bash";

async function main(): Promise<void> {
  const configuredSocket = process.env.GH_AW_RELAY_SOCKET ?? "/tmp/gh-aw/relay/ipc.sock";
  const ipcSocketPath = fs.existsSync(configuredSocket) ? configuredSocket : undefined;
  const sessionDir = process.env.CLAUDE_CONFIG_DIR ?? "/tmp/gh-aw/agent/durable-sessions/claude";
  const resumed = process.env.GH_AW_DURABLE_RESUMED === "true";
  const initialPrompt = process.env.GH_AW_INITIAL_PROMPT ?? "";
  const claudeCommand = process.env.GH_AW_CLAUDE_COMMAND ?? "claude";
  const mcpConfig = process.env.GH_AW_MCP_CONFIG;
  const allowedTools = process.env.GH_AW_CLAUDE_ALLOWED_TOOLS ?? DEFAULT_ALLOWED_TOOLS;
  const disallowedTools = process.env.GH_AW_CLAUDE_DISALLOWED_TOOLS ?? DEFAULT_DISALLOWED_TOOLS;
  const parsedIdleMs = Number.parseInt(process.env.GH_AW_IDLE_EXIT_MS ?? "", 10);
  // Unset: the bridge decides (it waits for follow-ups only when a relay is connected).
  const idleExitMs = Number.isFinite(parsedIdleMs) ? parsedIdleMs : undefined;

  // `--no-chrome` is verified in Claude Code CLI reference & gh-aw `claude_engine.go:253`
  const baseArgs: string[] = [
    "--no-chrome",
    "--permission-mode",
    "dontAsk",
    "--allowed-tools",
    allowedTools,
    "--disallowed-tools",
    disallowedTools,
  ];
  if (mcpConfig) {
    baseArgs.push("--strict-mcp-config", "--mcp-config", mcpConfig);
  }

  const exitCode = await runClaudeBridge({
    claudeCommand,
    claudeBaseArgs: baseArgs,
    initialPrompt,
    ipcSocketPath,
    sessionDir,
    resumed,
    idleExitMs,
    cwd: process.env.GITHUB_WORKSPACE ?? process.cwd(),
  });
  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `[claude-bridge] Fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
