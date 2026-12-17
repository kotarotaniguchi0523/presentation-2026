import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vite-plus/test";
import slideAgentGuard, {
  geminiBaseUrl,
  isAllowedTool,
  maxTurns,
} from "../../.github/workflows/pi-slide-agent/slide-agent-guard";
import { PI_TOOLS } from "../runner/pi-bridge-cli";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

/** The extension's handlers, registered against a stand-in for Pi's ExtensionAPI. */
function load(activeTools: string[] = []) {
  const handlers = new Map<string, Handler>();
  const providers: Array<[string, unknown]> = [];
  let active = activeTools;
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerProvider(name: string, config: unknown) {
      providers.push([name, config]);
    },
    getActiveTools: () => active,
    setActiveTools(names: string[]) {
      active = names;
    },
  };
  slideAgentGuard(pi as unknown as ExtensionAPI);
  const fire = (event: string, payload: Record<string, unknown> = {}, ctx = {}) =>
    handlers.get(event)!({ type: event, ...payload }, ctx);
  return { fire, providers, active: () => active };
}

describe("the Slide Agent's Pi guard extension", () => {
  it("allows the same tools the bridge gives Pi, and nothing else", () => {
    for (const tool of PI_TOOLS) {
      expect(isAllowedTool(tool.replace("*", "get_file_contents")), tool).toBe(true);
    }
    for (const tool of [
      "bash",
      "edit",
      "write",
      "powershell",
      "list_mcp_resources",
      "read_mcp_resource",
      "mcp__web-fetch__fetch",
      "mcp__githubx__issue_write",
      "mcp_github_get_me",
    ]) {
      expect(isAllowedTool(tool), tool).toBe(false);
    }
  });

  it("blocks a tool that is not allowed, whether the model or a script calls it", async () => {
    const { fire } = load();
    expect(
      await fire("tool_call", { toolName: "read", toolCallId: "c1", input: {} }),
    ).toBeUndefined();
    expect(
      await fire("tool_call", {
        toolName: "mcp__github__get_file_contents",
        toolCallId: "c2",
        input: {},
      }),
    ).toBeUndefined();
    expect(await fire("tool_call", { toolName: "bash", toolCallId: "c3", input: {} })).toEqual({
      block: true,
      reason: expect.stringContaining("bash is not available"),
    });
    expect(
      await fire("tool_call", {
        toolName: "write",
        toolCallId: "codemode_1/1",
        parentToolCallId: "codemode_1",
        input: {},
      }),
    ).toEqual({ block: true, reason: expect.stringContaining("write (called from a script)") });
  });

  it("takes disallowed tools off the model's list before a run", async () => {
    const { fire, active } = load(["read", "bash", "edit", "write", "codemode", "tool_search"]);
    await fire("before_agent_start");
    expect(active()).toEqual(["read", "codemode", "tool_search"]);
  });

  it("refuses RPC's own shell command", async () => {
    const { fire } = load();
    expect(await fire("user_bash", { command: "id", excludeFromContext: false, cwd: "/" })).toEqual(
      {
        result: {
          output: "Shell commands are disabled for the Slide Agent",
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      },
    );
  });

  it("puts /v1beta on the Gemini proxy only when the base URL has no version", async () => {
    expect(geminiBaseUrl({ api: "google-generative-ai", baseUrl: "http://api-proxy:10003" })).toBe(
      "http://api-proxy:10003/v1beta",
    );
    expect(geminiBaseUrl({ api: "google-generative-ai", baseUrl: "http://api-proxy:10003/" })).toBe(
      "http://api-proxy:10003/v1beta",
    );
    for (const baseUrl of [
      "http://api-proxy:10003/v1beta",
      "http://api-proxy:10003/v1beta/",
      "https://generativelanguage.googleapis.com/v1",
      "https://example.test/v1alpha",
    ]) {
      expect(geminiBaseUrl({ api: "google-generative-ai", baseUrl }), baseUrl).toBeUndefined();
    }
    expect(
      geminiBaseUrl({ api: "openai-completions", baseUrl: "http://api-proxy:10002" }),
    ).toBeUndefined();
    expect(geminiBaseUrl(undefined)).toBeUndefined();

    const { fire, providers } = load();
    await fire(
      "session_start",
      {},
      {
        model: {
          provider: "aw-gateway",
          api: "google-generative-ai",
          baseUrl: "http://api-proxy:10003",
        },
      },
    );
    await fire(
      "session_start",
      {},
      {
        model: {
          provider: "aw-gateway",
          api: "google-generative-ai",
          baseUrl: "http://api-proxy:10003/v1beta",
        },
      },
    );
    expect(providers).toEqual([["aw-gateway", { baseUrl: "http://api-proxy:10003/v1beta" }]]);
  });

  it("meters top-level tool results only, keeping their structured content", async () => {
    const { fire } = load();
    const ctx = { getContextUsage: () => ({ tokens: 1500, contextWindow: 128_000 }) };
    await fire("turn_start");
    await fire("message_end", {
      message: {
        role: "assistant",
        usage: { totalTokens: 1200, input: 800, cacheRead: 200, cost: { total: 0.0123 } },
      },
    });
    const structured = { items: [1, 2] };
    const top = (await fire(
      "tool_result",
      {
        toolName: "mcp__github__list_issues",
        toolCallId: "c1",
        content: [{ type: "text", text: "two issues" }],
        structuredContent: structured,
        isError: false,
      },
      ctx,
    )) as { content: Array<{ text: string }>; structuredContent: unknown };
    expect(top.structuredContent).toBe(structured);
    expect(top.content[0]).toEqual({ type: "text", text: "two issues" });
    expect(top.content[1]!.text).toMatch(
      /^\[meter\] turn 1 · context 1\.5k\/128\.0k · tokens 1\.2k \(20% cached\) · \$0\.01 · 0m\ds$/,
    );
    // A call a codemode script made returns to the script: no meter there
    expect(
      await fire(
        "tool_result",
        {
          toolName: "read",
          toolCallId: "codemode_1/1",
          parentToolCallId: "codemode_1",
          content: [{ type: "text", text: "file" }],
          isError: false,
        },
        ctx,
      ),
    ).toBeUndefined();
  });

  it("caps the model calls of one reply at the workflow's max-turns", async () => {
    expect(maxTurns("40")).toBe(40);
    for (const value of [undefined, "", "0", "-1", "2.5", "many"]) {
      expect(maxTurns(value), String(value)).toBeUndefined();
    }
    const previous = process.env.GH_AW_MAX_TURNS;
    process.env.GH_AW_MAX_TURNS = "2";
    try {
      const { fire } = load();
      let aborts = 0;
      const ctx = { abort: () => void aborts++ };
      const user = () => fire("message_start", { message: { role: "user", content: "go" } });
      /** One model call: with tools, or an error Pi retries, another call would follow. */
      const call = async (tools: boolean, stopReason = tools ? "toolUse" : "stop") => {
        const message = { role: "assistant", content: [], stopReason };
        await fire("turn_start", {}, ctx);
        await fire("message_end", { message });
        await fire("turn_end", { message, toolResults: tools ? [{}] : [] }, ctx);
      };
      await user();
      await call(true);
      expect(aborts).toBe(0);
      // The second call is the last allowed: going on to a third is stopped
      await call(true);
      expect(aborts).toBe(1);
      // A reply that ends at the cap is not stopped, so a queued follow-up still runs
      await user();
      await call(true);
      await call(false);
      expect(aborts).toBe(1);
      // The follow-up (same agent loop, no agent_start) gets a fresh count from its user message
      await user();
      await call(true);
      expect(aborts).toBe(1);
      // A failed or cut-off call at the cap is not retried past it
      await call(false, "error");
      expect(aborts).toBe(2);
      await call(false, "length");
      expect(aborts).toBe(3);
    } finally {
      if (previous === undefined) delete process.env.GH_AW_MAX_TURNS;
      else process.env.GH_AW_MAX_TURNS = previous;
    }
  });
});
