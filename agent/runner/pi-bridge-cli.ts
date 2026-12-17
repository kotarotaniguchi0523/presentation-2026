import fs from "node:fs";
import path from "node:path";
import { runPiBridge } from "./pi-bridge";
import { DEFAULT_PI_SESSION_DIR } from "./session-checkpoint";

/**
 * The tools Pi declares, and the only ones codemode scripts can reach: reading the checkout and
 * the read-only GitHub and safe-output MCP tools. bash, edit and write are not among them, and
 * the guard extension blocks anything else that is called, nested calls included.
 */
export const PI_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "codemode",
  "tool_search",
  "mcp__github__*",
  "mcp__safeoutputs__*",
];

/** The trusted extension, under .github/workflows/ where the agent's tokens cannot write. */
export const GUARD_EXTENSION = ".github/workflows/pi-slide-agent/slide-agent-guard.ts";

/** Pi's model id behind the AWF gateway: the one gh-aw resolved, or the workflow's own. */
export function gatewayModel(configured: string, resolvedFile?: string): string {
  let resolved = "";
  try {
    if (resolvedFile) resolved = fs.readFileSync(resolvedFile, "utf8").trim();
  } catch {
    // Not resolved (no AWF): the configured model is used as is.
  }
  const id = resolved || configured.slice(configured.indexOf("/") + 1);
  if (!id) throw new Error("GH_AW_PI_MODEL names no model");
  return `aw-gateway/${id}`;
}

/** What follows the bridge's own arguments: model, extensions, tools, and nothing discovered. */
export function piArgs(options: {
  model: string;
  guardExtension: string;
  providerExtension?: string;
}): string[] {
  return [
    "--model",
    options.model,
    // No extension, skill, template, theme or context file is discovered: only these load.
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-approve",
    ...(options.providerExtension ? ["--extension", options.providerExtension] : []),
    "--extension",
    options.guardExtension,
    "--extension",
    "builtin:mcp",
    "--extension",
    "builtin:codemode",
    "--extension",
    "builtin:tool-search",
    "--tools",
    PI_TOOLS.join(","),
  ];
}

async function main(): Promise<void> {
  const ipcSocketPath = process.env.GH_AW_RELAY_SOCKET ?? "/tmp/gh-aw/relay/ipc.sock";
  const sessionDir = process.env.GH_AW_PI_SESSION_DIR ?? DEFAULT_PI_SESSION_DIR;
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  // gh-aw's prompt.txt: the task framing only. The instruction arrives through the relay.
  const taskPrompt = process.env.GH_AW_INITIAL_PROMPT ?? "";
  const piCommand = process.env.GH_AW_PI_COMMAND ?? "pi";
  const guardExtension = path.join(workspace, GUARD_EXTENSION);
  if (!fs.existsSync(guardExtension)) {
    throw new Error(`The guard extension is missing at ${guardExtension}; refusing to start Pi`);
  }
  const providerExtension = process.env.GH_AW_PI_PROVIDER_EXTENSION;
  const parsedIdleMs = Number.parseInt(process.env.GH_AW_IDLE_EXIT_MS ?? "", 10);
  // Unset: the bridge's default applies.
  const idleExitMs = Number.isFinite(parsedIdleMs) ? parsedIdleMs : undefined;

  const exitCode = await runPiBridge({
    piCommand,
    piArgs: piArgs({
      model: gatewayModel(process.env.GH_AW_PI_MODEL ?? "", process.env.GH_AW_PI_MODEL_FILE),
      guardExtension,
      providerExtension:
        providerExtension && fs.existsSync(providerExtension) ? providerExtension : undefined,
    }),
    taskPrompt,
    ipcSocketPath,
    sessionDir,
    idleExitMs,
    cwd: workspace,
  });
  process.exit(exitCode);
}

if (process.argv[1] && /pi-bridge-cli\.(?:[cm]?js|ts)$/.test(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(
      `[pi-bridge] Fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
