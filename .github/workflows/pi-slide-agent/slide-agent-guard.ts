// The Generative Slide Agent's Pi extension: the run's read-only boundary and its meter.
//
// It lives under .github/workflows/ so no token without the `workflows` permission (the agent's,
// an App's) can change it through a push or PR, and it imports nothing but Pi's types: Pi loads it
// from the checkout inside the AWF sandbox, before the model sees anything. The bridge also runs Pi
// with `--tools` limited to the same tools; this blocks what gets past that, calls made from
// codemode scripts included.
//
// GH_AW_MAX_TURNS (the workflow's max-turns) caps the model calls of one reply, counted from its
// user message (follow-ups run in the same agent loop): at the cap a reply that would go on to
// another turn is aborted, and the bridge tells the browser.
//
// The meter follows Freehand (Microsoft Research, https://github.com/microsoft/FreeHand, MIT): one
// line after each tool result with the turn, context size, tokens, cost and elapsed time.

import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

/** Pi's read-only tools and the agent's own tools; keep in step with PI_TOOLS in pi-bridge-cli.ts. */
const ALLOWED_TOOLS = new Set(["read", "grep", "find", "ls", "codemode", "tool_search"]);
/** MCP servers the workflow gives the agent: GitHub (read-only toolsets) and safe outputs. */
const ALLOWED_MCP_PREFIXES = ["mcp__github__", "mcp__safeoutputs__"];

export function isAllowedTool(name: string): boolean {
  return ALLOWED_TOOLS.has(name) || ALLOWED_MCP_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The base URL Pi's Gemini client needs, or undefined when it already has one. gh-aw (v1.4.8)
 * points Pi at the AWF proxy root (http://api-proxy:10003), but Pi's google-generative-ai client
 * expects the base URL to carry the API version and adds none, while the proxy forwards the path
 * as is: every call went to /models/… and got 404. The host stays the same proxy.
 */
export function geminiBaseUrl(model: { api?: string; baseUrl?: string } | undefined) {
  if (model?.api !== "google-generative-ai" || !model.baseUrl) return undefined;
  const base = model.baseUrl.replace(/\/+$/, "");
  if (/\/v1(?:beta|alpha)?\d*$/.test(base)) return undefined;
  return `${base}/v1beta`;
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** The workflow's max-turns, if it sets a positive whole number. */
export function maxTurns(value = process.env.GH_AW_MAX_TURNS): number | undefined {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export default function slideAgentGuard(pi: ExtensionAPI) {
  const started = Date.now();
  const limit = maxTurns();
  let turn = 0;
  let callsThisReply = 0;
  let tokens = 0;
  let cached = 0;
  let input = 0;
  let cost = 0;

  pi.on("session_start", async (_event, ctx) => {
    const baseUrl = geminiBaseUrl(ctx.model);
    if (baseUrl && ctx.model) pi.registerProvider(ctx.model.provider, { baseUrl });
  });

  pi.on("before_agent_start", async () => {
    pi.setActiveTools(pi.getActiveTools().filter(isAllowedTool));
  });

  pi.on("tool_call", async (event: ToolCallEvent) => {
    if (isAllowedTool(event.toolName)) return;
    const via = event.parentToolCallId ? " (called from a script)" : "";
    return {
      block: true,
      reason: `${event.toolName}${via} is not available: the Slide Agent only reads repositories and writes slides in its reply`,
    };
  });

  // RPC's `bash` command (never sent by the bridge) runs a shell outside the model's tools.
  pi.on("user_bash", async () => ({
    result: {
      output: "Shell commands are disabled for the Slide Agent",
      exitCode: 1,
      cancelled: false,
      truncated: false,
    },
  }));

  pi.on("turn_start", async () => {
    turn++;
  });

  pi.on("message_start", async (event) => {
    if (event.message.role === "user") callsThisReply = 0;
  });

  pi.on("turn_end", async (event, ctx) => {
    // Tool results, or an error or cut-off reply Pi may retry, mean another model call could follow.
    const stopReason = (event.message as { stopReason?: string }).stopReason;
    const goesOn =
      event.toolResults.length > 0 || stopReason === "error" || stopReason === "length";
    if (limit !== undefined && callsThisReply >= limit && goesOn) ctx.abort();
  });

  pi.on("message_end", async (event) => {
    const m = event.message as {
      role: string;
      usage?: { totalTokens: number; input: number; cacheRead: number; cost: { total: number } };
    };
    if (m.role !== "assistant") return;
    callsThisReply++;
    if (!m.usage) return;
    tokens += m.usage.totalTokens;
    input += m.usage.input + m.usage.cacheRead;
    cached += m.usage.cacheRead;
    cost += m.usage.cost.total;
  });

  pi.on("tool_result", async (event, ctx) => {
    // Calls made inside a codemode script return to the script, not the model.
    if (event.parentToolCallId) return;
    const usage = ctx.getContextUsage();
    const size = usage?.tokens != null ? `${k(usage.tokens)}/${k(usage.contextWindow)}` : "?";
    const share = input ? ` (${Math.round((cached / input) * 100)}% cached)` : "";
    const secs = Math.round((Date.now() - started) / 1000);
    const line = `[meter] turn ${turn} · context ${size} · tokens ${k(tokens)}${share} · $${cost.toFixed(2)} · ${Math.floor(secs / 60)}m${secs % 60}s`;
    // Replacing content drops structuredContent unless it is passed back.
    return {
      content: [...event.content, { type: "text", text: line }],
      structuredContent: event.structuredContent,
    };
  });
}
