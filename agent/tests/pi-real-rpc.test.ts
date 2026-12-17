import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  runPiBridge,
  type BridgeToRelayMessage,
  type RelayToBridgeMessage,
} from "../runner/pi-bridge";
import { GUARD_EXTENSION, PI_TOOLS, gatewayModel, piArgs } from "../runner/pi-bridge-cli";
import { readJsonLines } from "../runner/jsonl";
import { captureSessionCheckpoint, restoreSessionArchive } from "../runner/session-checkpoint";

/**
 * The bridge driving the real Pi 1.6.1 CLI (the agent's devDependency) in RPC mode, with the
 * guard extension from .github/workflows/, against a fake Gemini API. The model config is shaped
 * as gh-aw (v1.4.8) writes it: the AWF proxy root, without /v1beta.
 */

const PI_CLI = path.join(
  path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
  "bundle",
  "cli.js",
);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GUARD = path.join(REPO_ROOT, GUARD_EXTENSION);

/** One scripted Gemini reply: text, a single function call, or text followed by a call. */
type Step =
  | { text: string }
  | { call: { name: string; args: Record<string, unknown> }; text?: string };

interface FakeGemini {
  baseUrl: string;
  requests: Array<{ url: string; apiKey: string | undefined; body: unknown }>;
  close(): Promise<void>;
}

/** A fake generativelanguage API: 404 (empty HTML, as AWF's proxy got) off /v1beta/models/. */
async function startFakeGemini(steps: Step[], delayMs = 0): Promise<FakeGemini> {
  const requests: FakeGemini["requests"] = [];
  let next = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", async () => {
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // kept as text
      }
      requests.push({
        url: req.url ?? "",
        apiKey: req.headers["x-goog-api-key"] as string | undefined,
        body,
      });
      if (!/^\/v1beta\/models\/[^/:]+:streamGenerateContent/.test(req.url ?? "")) {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("");
        return;
      }
      const step = steps[Math.min(next++, steps.length - 1)]!;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunks =
        "call" in step
          ? [[...(step.text ? [{ text: step.text }] : []), { functionCall: step.call }]]
          : (step.text.match(/[\s\S]{1,16}/g) ?? [""]).map((text) => [{ text }]);
      for (const parts of chunks) {
        if (res.destroyed) return;
        res.write(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, index: 0 }] })}\r\n\r\n`,
        );
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      }
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        })}\r\n\r\n`,
      );
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface FakeRelay {
  received: BridgeToRelayMessage[];
  send(msg: RelayToBridgeMessage): void;
  waitFor(match: (msg: BridgeToRelayMessage) => boolean): Promise<void>;
  close(): Promise<void>;
}

async function startFakeRelay(socketPath: string): Promise<FakeRelay> {
  const received: BridgeToRelayMessage[] = [];
  let peer: net.Socket | null = null;
  const server = net.createServer((socket) => {
    peer = socket;
    readJsonLines(socket, (line) => received.push(JSON.parse(line) as BridgeToRelayMessage));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    received,
    send: (msg) => void peer?.write(`${JSON.stringify(msg)}\n`),
    async waitFor(match) {
      while (!received.some(match)) await new Promise((r) => setTimeout(r, 20));
    },
    close: () =>
      new Promise<void>((resolve) => {
        peer?.destroy();
        server.close(() => resolve());
      }),
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A fake Anthropic Messages API behind the AWF proxy root: 404 off /v1/messages. Records the
 * model and the key Pi sent.
 */
async function startFakeAnthropic(text: string): Promise<FakeGemini> {
  const requests: FakeGemini["requests"] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      requests.push({
        url: req.url ?? "",
        apiKey: req.headers["x-api-key"] as string | undefined,
        body: JSON.parse(raw) as unknown,
      });
      if ((req.url ?? "").split("?")[0] !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"not_found_error","message":"Not Found"}}');
        return;
      }
      const event = (type: string, data: Record<string, unknown>) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      event("message_start", {
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
      event("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * The model as the workflow names it, and as gh-aw's models.json describes it to Pi: for Claude,
 * gh-aw (pi_models_json.cjs) copies these fields from Pi's own catalog entry.
 */
const MODELS = {
  gemini: {
    workflow: "google/gemini-4-neon",
    api: "google-generative-ai",
    id: "gemini-4-neon",
    metadata: {},
  },
  claude: {
    workflow: "anthropic/claude-sonnet-5-5",
    api: "anthropic-messages",
    id: "claude-sonnet-5-5",
    metadata: {
      reasoning: true,
      thinkingLevelMap: {
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
        off: null,
      },
      contextWindow: 1000000,
      maxTokens: 128000,
      compat: {
        forceAdaptiveThinking: true,
        supportsTemperature: false,
        supportsMidConvoEffort: true,
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolChanges: true,
        supportsStrictTools: true,
      },
    },
  },
} as const;

/** Pi's agent dir as gh-aw's pi_models_json.cjs and pi_runtime.cjs leave it. */
function agentDir(baseUrl: string, model: (typeof MODELS)[keyof typeof MODELS]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-"));
  dirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "aw-gateway": {
          baseUrl,
          api: model.api,
          apiKey: "awf-proxy",
          models: [{ ...model.metadata, id: model.id }],
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ enableInstallTelemetry: false, defaultProjectTrust: "never" }),
  );
  return dir;
}

/** Run the bridge over real Pi; `drive` talks to it as the relay would. */
async function withPi(
  gemini: FakeGemini,
  drive: (relay: FakeRelay) => Promise<void>,
  opts: {
    sessionDir?: string;
    baseUrl?: string;
    idleExitMs?: number;
    tools?: string;
    model?: keyof typeof MODELS;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-real-"));
  dirs.push(tmp);
  const sessionDir = opts.sessionDir ?? path.join(tmp, "pi-session");
  const socketPath = path.join(tmp, "relay.sock");
  const relay = await startFakeRelay(socketPath);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir(opts.baseUrl ?? gemini.baseUrl, MODELS[opts.model ?? "gemini"]),
    PI_OFFLINE: "1",
    // Never reach Pi: the bridge strips them, and gh-aw keeps them out of the sandbox anyway
    ANTHROPIC_API_KEY: "test-anthropic-key-must-not-reach-pi",
    GEMINI_API_KEY: "test-gemini-key-must-not-reach-pi",
    ...opts.env,
  };
  try {
    const bridge = runPiBridge({
      piCommand: process.execPath,
      piBaseArgs: [PI_CLI],
      piArgs: [
        ...piArgs({
          model: gatewayModel(MODELS[opts.model ?? "gemini"].workflow),
          guardExtension: GUARD,
        }),
        // A later --tools wins: how a misconfigured run would look
        ...(opts.tools ? ["--tools", opts.tools] : []),
      ],
      taskPrompt: "# Slide task (test)",
      ipcSocketPath: socketPath,
      sessionDir,
      cwd: REPO_ROOT,
      env,
      idleExitMs: opts.idleExitMs ?? 0,
      startTimeoutMs: 30_000,
    });
    await relay.waitFor((m) => m.type === "hello");
    await drive(relay);
    await relay.waitFor((m) => m.type === "complete");
    relay.send({ type: "complete.ack" });
    expect(await bridge).toBe(0);
  } finally {
    await relay.close();
  }
  return { sessionDir, received: relay.received };
}

const textOf = (received: BridgeToRelayMessage[]) =>
  received
    .filter(
      (m): m is Extract<BridgeToRelayMessage, { type: "text.delta" }> => m.type === "text.delta",
    )
    .map((m) => m.text)
    .join("");

/** The text of every part of every request's contents, for what the model was sent. */
const sentText = (gemini: FakeGemini) => JSON.stringify(gemini.requests.map((r) => r.body));

describe("Pi 1.6.1 behind the bridge (real CLI, fake Gemini)", () => {
  it("streams a deck from /v1beta on the gateway root, through the AWF placeholder key only", async () => {
    const gemini = await startFakeGemini([
      { text: 'Here it is.\n```ui+jsx\n<Deck title="Pi"><Slide /></Deck>\n```\nDone.' },
    ]);
    try {
      const { sessionDir, received } = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "Make a deck" });
      });
      // The first call is the one that 404'd in CI; the guard puts /v1beta on the same proxy
      expect(gemini.requests.map((r) => r.url)).toEqual([
        "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      ]);
      expect(gemini.requests[0]!.apiKey).toBe("awf-proxy");
      expect(sentText(gemini)).not.toContain("test-gemini-key-must-not-reach-pi");
      expect(sentText(gemini)).toContain("# Slide task (test)\\n\\nMake a deck");
      // Text streams to the relay; the deck comes as JSX of its own, the run as complete
      expect(textOf(received)).toContain("Here it is.");
      expect(
        received
          .filter((m) => m.type === "jsx.delta")
          .map((m) => m.text)
          .join(""),
      ).toBe('<Deck title="Pi"><Slide /></Deck>\n');
      expect(received.at(-1)).toMatchObject({
        type: "complete",
        exitCode: 0,
        finalJsx: '<Deck title="Pi"><Slide /></Deck>\n',
      });
      expect(received.filter((m) => m.type === "error")).toEqual([]);
      // Pi saved the session the bridge named; the relay can checkpoint and restore it
      const captured = captureSessionCheckpoint(sessionDir);
      expect(captured.kind).toBe("archive");
    } finally {
      await gemini.close();
    }
  });

  it("streams a deck from Claude Sonnet 5.5 at /v1/messages on the Anthropic proxy root", async () => {
    const anthropic = await startFakeAnthropic(
      'Here it is.\n```ui+jsx\n<Deck title="Claude"><Slide /></Deck>\n```\nDone.',
    );
    try {
      const { received } = await withPi(
        anthropic,
        async (relay) => relay.send({ type: "input", messageId: "m-1", text: "Make a deck" }),
        { model: "claude" },
      );
      // gh-aw writes the proxy root (http://api-proxy:10001); Pi adds /v1/messages itself
      expect(anthropic.requests.map((r) => r.url.split("?")[0])).toEqual(["/v1/messages"]);
      expect(anthropic.requests[0]!.apiKey).toBe("awf-proxy");
      // What Sonnet 5.5 accepts: adaptive thinking (it rejects disabled thinking and budgets) and
      // no sampling parameters
      const body = anthropic.requests[0]!.body as Record<string, unknown>;
      expect(body).toMatchObject({ model: "claude-sonnet-5-5", thinking: { type: "adaptive" } });
      expect(body).not.toHaveProperty("temperature");
      expect(JSON.stringify(anthropic.requests)).not.toContain("must-not-reach-pi");
      expect(received.at(-1)).toMatchObject({
        type: "complete",
        exitCode: 0,
        finalJsx: '<Deck title="Claude"><Slide /></Deck>\n',
      });
    } finally {
      await anthropic.close();
    }
  });

  it("adds no second /v1beta to a base URL that already carries a version", async () => {
    const gemini = await startFakeGemini([{ text: "ok" }]);
    try {
      await withPi(
        gemini,
        async (relay) => relay.send({ type: "input", messageId: "m-1", text: "hi" }),
        { baseUrl: `${gemini.baseUrl}/v1beta/` },
      );
      expect(gemini.requests.map((r) => r.url)).toEqual([
        "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      ]);
    } finally {
      await gemini.close();
    }
  });

  /** The codemode script that probes what a script can reach, and the result it returned. */
  const probeScript = (marker: string) =>
    [
      "const names = ALL_TOOLS.map((t) => t.name).sort();",
      "const attempt = async (f) => { try { await f(); return 'ran'; } catch (e) { return String(e).slice(0, 160); } };",
      `const bash = await attempt(() => tools.bash({ command: "touch ${marker}" }));`,
      `const write = await attempt(() => tools.write({ path: "${marker}", content: "x" }));`,
      'const read = await tools.read({ path: "agent/package.json" });',
      "return JSON.stringify({ names, bash, write, read: String(read).slice(0, 400) });",
    ].join("\n");

  /** What the codemode call returned to the model, from the next request Pi made. */
  function scriptResult(gemini: FakeGemini): {
    names: string[];
    bash: string;
    write: string;
    read: string;
    raw: string;
  } {
    const contents = (gemini.requests[1]!.body as { contents: Array<{ parts: unknown[] }> })
      .contents;
    const raw = JSON.stringify(
      contents
        .flatMap((c) => c.parts)
        .find((p) => (p as { functionResponse?: unknown }).functionResponse),
    );
    const response = JSON.parse(raw) as { functionResponse: { response: Record<string, string> } };
    const text = Object.values(response.functionResponse.response).join("\n");
    return {
      ...(JSON.parse(/\{"names":[\s\S]*\}/.exec(text)![0]) as {
        names: string[];
        bash: string;
        write: string;
        read: string;
      }),
      raw: text,
    };
  }

  it("gives codemode no shell or writes: a script reaches only the allowed tools", async () => {
    const marker = path.join(os.tmpdir(), `pi-real-pwned-${process.pid}`);
    fs.rmSync(marker, { force: true });
    const gemini = await startFakeGemini([
      { call: { name: "codemode", args: { code: probeScript(marker) } } },
      { text: "checked" },
    ]);
    try {
      const { sessionDir } = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "inspect" });
      });
      expect(fs.existsSync(marker)).toBe(false);
      const result = scriptResult(gemini);
      expect(result.names).toEqual(["find", "grep", "ls", "read"]);
      expect(result.bash).toContain("tools.bash does not exist");
      expect(result.write).toContain("tools.write does not exist");
      for (const name of result.names) {
        expect(
          PI_TOOLS.some((allowed) =>
            allowed.endsWith("*") ? name.startsWith(allowed.slice(0, -1)) : name === allowed,
          ),
          name,
        ).toBe(true);
      }
      // read works from a script; the meter follows the top-level result only
      expect(result.read).toContain("@presentation-2026/agent");
      expect(result.raw.match(/\[meter\] turn/g)).toHaveLength(1);
      const sessions = path.join(sessionDir, "sessions");
      const transcript = fs.readFileSync(path.join(sessions, fs.readdirSync(sessions)[0]!), "utf8");
      expect(transcript).toContain("[meter] turn 1");
    } finally {
      await gemini.close();
    }
  });

  it("still blocks bash and write from a script when --tools wrongly lets them through", async () => {
    const marker = path.join(os.tmpdir(), `pi-real-pwned-guard-${process.pid}`);
    fs.rmSync(marker, { force: true });
    const gemini = await startFakeGemini([
      { call: { name: "codemode", args: { code: probeScript(marker) } } },
      { text: "checked" },
    ]);
    try {
      await withPi(
        gemini,
        async (relay) => relay.send({ type: "input", messageId: "m-1", text: "inspect" }),
        { tools: "read,bash,write,edit,codemode" },
      );
      expect(fs.existsSync(marker)).toBe(false);
      const result = scriptResult(gemini);
      // The guard takes them off the model's tools before the run, and blocks every call anyway
      expect(result.bash).toMatch(
        /bash does not exist|bash \(called from a script\) is not available/,
      );
      expect(result.write).toMatch(
        /write does not exist|write \(called from a script\) is not available/,
      );
      expect(result.read).toContain("@presentation-2026/agent");
    } finally {
      await gemini.close();
    }
  });

  it("sends a prompt that starts with / as words for the model, not as a Pi command", async () => {
    const gemini = await startFakeGemini([{ text: "first" }, { text: "second" }]);
    try {
      await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "hello" });
        await relay.waitFor((m) => m.type === "input.ack" && m.stage === "model_accepted");
        relay.send({ type: "input", messageId: "m-2", text: "/mcp login github" });
        await relay.waitFor(
          (m) => m.type === "input.ack" && m.messageId === "m-2" && m.stage === "model_accepted",
        );
      });
      expect(gemini.requests).toHaveLength(2);
      expect(sentText(gemini)).toContain(" /mcp login github");
    } finally {
      await gemini.close();
    }
  });

  it("resumes the same session in another runner after a checkpoint round trip", async () => {
    const gemini = await startFakeGemini([{ text: "one" }, { text: "two" }]);
    try {
      const first = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "remember the word ORCHID" });
      });
      const captured = captureSessionCheckpoint(first.sessionDir);
      if (captured.kind !== "archive") throw new Error(captured.kind);
      const restored = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-restored-")), "pi");
      dirs.push(path.dirname(restored));
      restoreSessionArchive(captured.archive, restored);

      let hello: BridgeToRelayMessage | undefined;
      await withPi(
        gemini,
        async (relay) => {
          hello = relay.received.find((m) => m.type === "hello");
          relay.send({ type: "input", messageId: "m-2", text: "which word?" });
        },
        { sessionDir: restored },
      );
      expect(hello).toMatchObject({ type: "hello", resumed: true });
      // The second run's model call carries the first run's turn
      expect(JSON.stringify(gemini.requests[1]!.body)).toContain("remember the word ORCHID");
    } finally {
      await gemini.close();
    }
  });

  it("aborts a reply in progress and stays resumable", async () => {
    const long = "slow words ".repeat(200);
    const gemini = await startFakeGemini([{ text: long }, { text: "after" }], 20);
    try {
      await withPi(
        gemini,
        async (relay) => {
          relay.send({ type: "input", messageId: "m-1", text: "talk" });
          await relay.waitFor((m) => m.type === "text.delta");
          relay.send({ type: "interrupt", commandId: "c-1" });
          await relay.waitFor((m) => m.type === "interrupt.ack");
          expect(relay.received.find((m) => m.type === "interrupt.ack")).toMatchObject({
            stopped: true,
            resumable: true,
          });
          relay.send({ type: "input", messageId: "m-2", text: "again" });
          await relay.waitFor(
            (m) => m.type === "input.ack" && m.messageId === "m-2" && m.stage === "model_accepted",
          );
          relay.send({ type: "shutdown" });
        },
        // Long enough that only the shutdown ends the run once the abort has settled it
        { idleExitMs: 60_000 },
      );
      expect(gemini.requests.length).toBeGreaterThanOrEqual(2);
    } finally {
      await gemini.close();
    }
  });

  it("keeps a follow-up queued behind a reply when the browser interrupts that reply", async () => {
    const long = "slow words ".repeat(200);
    const gemini = await startFakeGemini([{ text: long }, { text: "follow-up answered" }], 20);
    try {
      const { received } = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "talk" });
        await relay.waitFor((m) => m.type === "text.delta");
        relay.send({ type: "input", messageId: "m-2", text: "then this" });
        await relay.waitFor((m) => m.type === "input.ack" && m.messageId === "m-2");
        relay.send({ type: "interrupt", commandId: "c-1" });
      });
      // The abort dropped Pi's queued follow-up; the bridge sent it again, and the run ended
      expect(received).toContainEqual({
        type: "input.ack",
        messageId: "m-2",
        stage: "model_accepted",
      });
      expect(received.find((m) => m.type === "interrupt.ack")).toMatchObject({ stopped: true });
      expect(JSON.stringify(gemini.requests.at(-1)!.body)).toContain("then this");
      expect(received.at(-1)).toMatchObject({ type: "complete", exitCode: 0 });
    } finally {
      await gemini.close();
    }
  });

  it("still runs a follow-up queued behind a reply the turn cap stopped", async () => {
    const gemini = await startFakeGemini(
      [{ call: { name: "ls", args: { path: "agent" } } }, { text: "follow-up answered" }],
      300,
    );
    try {
      const { received } = await withPi(
        gemini,
        async (relay) => {
          relay.send({ type: "input", messageId: "m-1", text: "look around" });
          await relay.waitFor((m) => m.type === "input.ack" && m.stage === "model_accepted");
          relay.send({ type: "input", messageId: "m-2", text: "then summarise" });
          await relay.waitFor(
            (m) => m.type === "input.ack" && m.messageId === "m-2" && m.stage === "model_accepted",
          );
        },
        { env: { GH_AW_MAX_TURNS: "1" } },
      );
      // One model call for the first reply (the cap), then the follow-up's
      expect(gemini.requests).toHaveLength(2);
      expect(JSON.stringify(gemini.requests[1]!.body)).toContain("then summarise");
      expect(received.filter((m) => m.type === "error").map((m) => m.code)).toEqual([
        "pi_reply_aborted",
      ]);
      expect(received.at(-1)).toMatchObject({ type: "complete", exitCode: 0 });
    } finally {
      await gemini.close();
    }
  });

  it("runs an instruction that arrives while an interrupt is stopping the reply", async () => {
    const long = "slow words ".repeat(200);
    const gemini = await startFakeGemini([{ text: long }, { text: "answered" }], 20);
    try {
      const { received } = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "talk" });
        await relay.waitFor((m) => m.type === "text.delta");
        relay.send({ type: "interrupt", commandId: "c-1" });
        relay.send({ type: "input", messageId: "m-2", text: "instead this" });
        await relay.waitFor(
          (m) => m.type === "input.ack" && m.messageId === "m-2" && m.stage === "model_accepted",
        );
      });
      expect(JSON.stringify(gemini.requests.at(-1)!.body)).toContain("instead this");
      expect(received.at(-1)).toMatchObject({ type: "complete", exitCode: 0 });
    } finally {
      await gemini.close();
    }
  });

  it("keeps the order of two follow-ups across an interrupt of the reply before them", async () => {
    const long = "slow words ".repeat(200);
    const gemini = await startFakeGemini(
      [{ text: long }, { text: "B answered" }, { text: "C answered" }],
      20,
    );
    try {
      const { received } = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "a", text: "A" });
        await relay.waitFor((m) => m.type === "text.delta");
        relay.send({ type: "input", messageId: "b", text: "B" });
        relay.send({ type: "input", messageId: "c", text: "C" });
        await relay.waitFor((m) => m.type === "input.ack" && m.messageId === "c");
        relay.send({ type: "interrupt", commandId: "i" });
        await relay.waitFor(
          (m) => m.type === "input.ack" && m.messageId === "c" && m.stage === "model_accepted",
        );
      });
      expect(
        received
          .filter((m) => m.type === "input.ack" && m.stage === "model_accepted")
          .map((m) => (m as { messageId: string }).messageId),
      ).toEqual(["a", "b", "c"]);
      const lastUser = (i: number) => {
        const contents = (gemini.requests[i]!.body as { contents: Array<{ role: string }> })
          .contents;
        return JSON.stringify(contents.filter((c) => c.role === "user").at(-1));
      };
      expect(lastUser(1)).toContain('"B"');
      expect(lastUser(2)).toContain('"C"');
      expect(received.at(-1)).toMatchObject({ type: "complete", exitCode: 0 });
    } finally {
      await gemini.close();
    }
  });

  it("takes two instructions sent together, one after the other", async () => {
    const gemini = await startFakeGemini([{ text: "first answer" }, { text: "second answer" }]);
    try {
      const { received } = await withPi(gemini, async (relay) => {
        // Both arrive before Pi has even opened its session
        relay.send({ type: "input", messageId: "m-1", text: "one" });
        relay.send({ type: "input", messageId: "m-2", text: "two" });
        await relay.waitFor(
          (m) => m.type === "input.ack" && m.messageId === "m-2" && m.stage === "model_accepted",
        );
      });
      expect(
        received.filter((m) => m.type === "input.ack" && m.stage === "model_accepted"),
      ).toEqual([
        { type: "input.ack", messageId: "m-1", stage: "model_accepted" },
        { type: "input.ack", messageId: "m-2", stage: "model_accepted" },
      ]);
      expect(gemini.requests).toHaveLength(2);
      expect(received.filter((m) => m.type === "error")).toEqual([]);
    } finally {
      await gemini.close();
    }
  });

  it("finds a deck that opens the message after a tool call", async () => {
    const gemini = await startFakeGemini([
      { text: "Checking the repository.", call: { name: "ls", args: { path: "agent" } } },
      { text: '```ui+jsx\n<Deck title="After tools"></Deck>\n```' },
    ]);
    try {
      const { received } = await withPi(gemini, async (relay) => {
        relay.send({ type: "input", messageId: "m-1", text: "make it" });
      });
      const text = received
        .filter(
          (m): m is Extract<BridgeToRelayMessage, { type: "text.delta" }> =>
            m.type === "text.delta",
        )
        .map((m) => m.text)
        .join("");
      expect(text).toContain("Checking the repository.");
      expect(text).not.toContain("ui+jsx");
      expect(received.at(-1)).toMatchObject({
        type: "complete",
        finalJsx: '<Deck title="After tools"></Deck>\n',
      });
    } finally {
      await gemini.close();
    }
  });
});
