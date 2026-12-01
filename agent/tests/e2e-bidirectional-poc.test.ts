import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import { runClaudeBridge } from "../runner/claude-bridge";
import { redactSensitiveText } from "../runner/redact";
import { startHostRelay } from "../runner/relay";
import * as v from "valibot";
import { DoToBrowserMessageSchema, type DoToBrowserMessage } from "../src/protocol";
import {
  ConversationCoordinator,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../src/session/conversation-do";
import { createSqliteStorage } from "./helpers/fake-do";

function rawDataToUtf8(raw: RawData): string {
  return new TextDecoder().decode(Array.isArray(raw) ? Buffer.concat(raw) : raw);
}

class WsAdapter implements WebSocketLike {
  private attachment: unknown = null;
  constructor(private readonly ws: WebSocket) {}
  send(message: string): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(message);
  }
  close(code?: number, reason?: string): void {
    this.ws.close(code, reason);
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

function createRealSqliteDoServer() {
  const sql = createSqliteStorage();

  const tagged = new Map<string, Set<WsAdapter>>();
  const ctx: DurableObjectStateLike = {
    storage: { sql },
    acceptWebSocket(ws, tags = []) {
      for (const tag of tags) {
        let set = tagged.get(tag);
        if (!set) {
          set = new Set();
          tagged.set(tag, set);
        }
        set.add(ws as WsAdapter);
      }
    },
    getWebSockets(tag) {
      if (!tag) return [];
      return [...(tagged.get(tag) ?? [])];
    },
  };

  const coord = new ConversationCoordinator(ctx);
  const server = http.createServer();
  const wss = new WebSocketServer({ server });

  wss.on("connection", (ws, req) => {
    const adapter = new WsAdapter(ws);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const role = url.pathname.startsWith("/ws/runner") ? "runner" : "browser";
    const runId = Number.parseInt(url.searchParams.get("runId") ?? "0", 10);
    const attempt = Number.parseInt(url.searchParams.get("attempt") ?? "1", 10);

    coord.attachSocket(adapter, {
      role,
      connectedAt: new Date().toISOString(),
      exp: Math.floor(Date.now() / 1000) + 600,
      runId: role === "runner" ? runId : undefined,
      attempt: role === "runner" ? attempt : undefined,
    });

    ws.on("message", (data) => {
      coord.handleWebSocketMessage(adapter, rawDataToUtf8(data));
    });
    ws.on("close", () => {
      for (const set of tagged.values()) set.delete(adapter);
      coord.handleWebSocketClose(adapter);
    });
  });

  return { coord, server, wss };
}

describe("Phase 1 & 3 E2E: Browser <-> SQLite DO <-> Host Relay <-> Unix Socket <-> Claude Bridge <-> Claude CLI", () => {
  it("streams real incremental deltas, accepts mid-run follow-up with 3-stage ACK, redacts secrets, and resumes exact session in Run 2", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-poc-"));
    const sessionDir = path.join(tmpDir, "claude-session");
    const ipcSock1 = path.join(tmpDir, "relay-1.sock");
    const ipcSock2 = path.join(tmpDir, "relay-2.sock");
    const mockClaudeScript = path.resolve(import.meta.dirname, "../runner/mock-claude.ts");

    const { coord, server, wss } = createRealSqliteDoServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      coord.init({
        repositoryId: "repo-e2e",
        issueNumber: 1,
        issueUrl: "https://github.com/owner/central/issues/1",
        title: "E2E PoC",
        targetRepos: ["owner/repo-a", "owner/repo-b"],
      });

      // --- RUN 1: Initial generation + live mid-run follow-up input ---
      const dummyGhToken = ["ghp", "1234567890abcdefghijklmno"].join("_");
      const dummyAnthropicKey = ["sk", "ant", "secretvalue1234567890"].join("-");
      coord.reserveDispatch("init-1");
      coord.registerDispatchedRun({
        runRef: { repositoryId: "repo-e2e", runId: 501, attempt: 1 },
        initialPromptMessageId: "init-1",
        initialPromptText: `Create architecture deck (secret ${dummyGhToken})`,
      });

      const browserEvents: DoToBrowserMessage[] = [];
      const browserWs = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/1`);
      await new Promise<void>((resolve) => browserWs.once("open", resolve));

      let jsxDeltaCountBeforeFollowUp = 0;
      let sentFollowUp = false;
      let sawModelAck = false;
      let sawRevision2 = false;

      browserWs.on("message", (raw) => {
        const msg = JSON.parse(rawDataToUtf8(raw)) as DoToBrowserMessage;
        browserEvents.push(msg);

        if (msg.type === "event") {
          if (msg.event.event.type === "jsx.delta") {
            if (msg.event.revision === 1) {
              jsxDeltaCountBeforeFollowUp += 1;
              // As soon as initial streaming is observed mid-run, send a live follow-up!
              if (!sentFollowUp && jsxDeltaCountBeforeFollowUp >= 3) {
                sentFollowUp = true;
                browserWs.send(
                  JSON.stringify({
                    type: "input",
                    messageId: "live-followup-1",
                    text: "Add a summary callout on slide 2",
                    viewContext: { slideIndex: 0, slideCount: 2 },
                  }),
                );
              }
            }
            if (msg.event.revision >= 2) {
              sawRevision2 = true;
            }
          }
          if (
            msg.event.event.type === "input.ack" &&
            msg.event.event.messageId === "live-followup-1" &&
            msg.event.event.stage === "model_accepted"
          ) {
            sawModelAck = true;
          }
        }
      });

      const relay1 = await startHostRelay({
        workerWsUrl: `ws://127.0.0.1:${port}/ws/runner/1?runId=501&attempt=1`,
        ipcSocketPath: ipcSock1,
        runId: 501,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token",
      });

      const exitCode1 = await runClaudeBridge({
        claudeCommand: process.execPath,
        claudeBaseArgs: ["--experimental-strip-types", mockClaudeScript],
        initialPrompt: `Create architecture deck ${dummyGhToken}`,
        ipcSocketPath: ipcSock1,
        sessionDir,
        resumed: false,
        idleExitMs: 350,
      });

      // Allow final messages to flush over WS
      await new Promise((r) => setTimeout(r, 150));
      await relay1.close();

      expect(exitCode1).toBe(0);
      expect(jsxDeltaCountBeforeFollowUp).toBeGreaterThanOrEqual(3);
      expect(sentFollowUp).toBe(true);
      expect(sawModelAck).toBe(true);
      expect(sawRevision2).toBe(true);

      // Verify secret redaction & no internal thinking leakage (Spec §5.3 & §16)
      const allSerialized = JSON.stringify(browserEvents);
      expect(allSerialized).not.toContain(dummyGhToken);
      expect(allSerialized).not.toContain("INTERNAL_THINKING_MUST_NOT_LEAK");
      expect(redactSensitiveText(`token ${dummyAnthropicKey}`)).toBe("token [REDACTED]");

      // Confirm Run 1 completion & checkpoint saved
      const sessionJsonPath = path.join(sessionDir, "session.json");
      expect(fs.existsSync(sessionJsonPath)).toBe(true);
      const savedSession = JSON.parse(fs.readFileSync(sessionJsonPath, "utf8")) as { id: string };

      // GitHub reports the workflow done once the checkpoint upload finished
      expect(coord.getSnapshot()!.state.status).toBe("finalizing");
      coord.reconcileCompletedRun(501, 1, "success");
      expect(coord.getSnapshot()!.state.lastCheckpointRun?.runId).toBe(501);

      // --- RUN 2: Resume exact native session in a new run ---
      coord.reserveDispatch("init-2");
      coord.registerDispatchedRun({
        runRef: { repositoryId: "repo-e2e", runId: 502, attempt: 1 },
        initialPromptMessageId: "init-2",
        initialPromptText: "Continue from previous session",
      });

      const run2Texts: string[] = [];
      browserWs.on("message", (raw) => {
        const msg = JSON.parse(rawDataToUtf8(raw)) as DoToBrowserMessage;
        if (
          msg.type === "event" &&
          msg.event.runId === 502 &&
          msg.event.event.type === "text.delta"
        ) {
          run2Texts.push(msg.event.event.text);
        }
      });

      const relay2 = await startHostRelay({
        workerWsUrl: `ws://127.0.0.1:${port}/ws/runner/1?runId=502&attempt=1`,
        ipcSocketPath: ipcSock2,
        runId: 502,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token-2",
      });

      const exitCode2 = await runClaudeBridge({
        claudeCommand: process.execPath,
        claudeBaseArgs: ["--experimental-strip-types", mockClaudeScript],
        initialPrompt: "Continue from previous session",
        ipcSocketPath: ipcSock2,
        sessionDir,
        resumed: true,
        idleExitMs: 250,
      });

      await new Promise((r) => setTimeout(r, 150));
      await relay2.close();
      browserWs.close();

      expect(exitCode2).toBe(0);
      // Verify same exact session UUID was preserved and prior history was restored!
      const savedAfterRun2 = JSON.parse(fs.readFileSync(sessionJsonPath, "utf8")) as { id: string };
      expect(savedAfterRun2.id).toBe(savedSession.id);
      expect(run2Texts.join("")).toContain("前回の会話");
    } finally {
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles live interrupt via SIGINT, reports stopped+resumable, and accepts a follow-up prompt in the same session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-int-"));
    const sessionDir = path.join(tmpDir, "claude-session");
    const ipcSock = path.join(tmpDir, "relay-int.sock");
    const mockClaudeScript = path.resolve(import.meta.dirname, "../runner/mock-claude.ts");

    const { coord, server, wss } = createRealSqliteDoServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      coord.init({
        repositoryId: "repo-int",
        issueNumber: 2,
        issueUrl: null,
        title: "Interrupt PoC",
        targetRepos: [],
      });
      coord.reserveDispatch("init-int");
      coord.registerDispatchedRun({
        runRef: { repositoryId: "repo-int", runId: 601, attempt: 1 },
        initialPromptMessageId: "init-int",
        initialPromptText: "Generate a long deck that will be interrupted",
      });

      const browserWs = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/2`);
      await new Promise<void>((resolve) => browserWs.once("open", resolve));

      let sentInterrupt = false;
      let interruptResult: { stopped: boolean; resumable: boolean } | null = null;
      let postInterruptText = "";

      browserWs.on("message", (raw) => {
        const msg = JSON.parse(rawDataToUtf8(raw)) as DoToBrowserMessage;
        if (msg.type !== "event") return;

        if (!sentInterrupt && msg.event.event.type === "text.delta") {
          sentInterrupt = true;
          browserWs.send(JSON.stringify({ type: "interrupt", commandId: "cmd-int-1" }));
        } else if (
          msg.event.event.type === "interrupt.result" &&
          msg.event.event.commandId === "cmd-int-1"
        ) {
          interruptResult = {
            stopped: msg.event.event.stopped,
            resumable: msg.event.event.resumable,
          };
          // Immediately send a fresh direction in the SAME running Claude session
          browserWs.send(
            JSON.stringify({
              type: "input",
              messageId: "post-int-followup",
              text: "Switch topic to Cloudflare Durable Objects",
            }),
          );
        } else if (interruptResult && msg.event.event.type === "text.delta") {
          postInterruptText += msg.event.event.text;
        }
      });

      const relay = await startHostRelay({
        workerWsUrl: `ws://127.0.0.1:${port}/ws/runner/2?runId=601&attempt=1`,
        ipcSocketPath: ipcSock,
        runId: 601,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token",
      });

      const exitCode = await runClaudeBridge({
        claudeCommand: process.execPath,
        claudeBaseArgs: ["--experimental-strip-types", mockClaudeScript],
        initialPrompt: "Generate a long deck that will be interrupted",
        ipcSocketPath: ipcSock,
        sessionDir,
        resumed: false,
        idleExitMs: 500,
      });

      await new Promise((r) => setTimeout(r, 150));
      await relay.close();
      browserWs.close();

      expect(exitCode).toBe(0);
      expect(interruptResult).toEqual({ stopped: true, resumable: true });
      expect(postInterruptText).toContain("Cloudflare Durable Objects");
    } finally {
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ends a live run when the browser asks: Claude finishes its reply and exits, the checkpoint is saved, and later input is refused", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-close-"));
    const sessionDir = path.join(tmpDir, "claude-session");
    const ipcSock = path.join(tmpDir, "relay-close.sock");
    const mockClaudeScript = path.resolve(import.meta.dirname, "../runner/mock-claude.ts");

    const { coord, server, wss } = createRealSqliteDoServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      coord.init({
        repositoryId: "repo-close",
        issueNumber: 3,
        issueUrl: null,
        title: "Close PoC",
        targetRepos: [],
      });
      coord.reserveDispatch("init-close");
      coord.registerDispatchedRun({
        runRef: { repositoryId: "repo-close", runId: 701, attempt: 1 },
        initialPromptMessageId: "init-close",
        initialPromptText: "Generate a deck, then stop when asked",
      });

      const browserWs = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/3`);
      await new Promise<void>((resolve) => browserWs.once("open", resolve));

      let sentClose = false;
      let replyText = "";
      const errorCodes: string[] = [];
      const lateAckStages: string[] = [];
      browserWs.on("message", (raw) => {
        const msg = v.parse(DoToBrowserMessageSchema, JSON.parse(rawDataToUtf8(raw)));
        if (msg.type !== "event") return;
        const ev = msg.event.event;
        if (ev.type === "text.delta") {
          replyText += ev.text;
          if (!sentClose) {
            sentClose = true;
            // Mid-reply: the reply still completes, but nothing sent after the close is taken
            browserWs.send(JSON.stringify({ type: "close", commandId: "cmd-close-1" }));
            browserWs.send(
              JSON.stringify({ type: "input", messageId: "after-close", text: "one more slide" }),
            );
          }
        } else if (ev.type === "error" && ev.code) {
          errorCodes.push(ev.code);
        } else if (ev.type === "input.ack" && ev.messageId === "after-close") {
          lateAckStages.push(ev.stage);
        }
      });

      const relay = await startHostRelay({
        workerWsUrl: `ws://127.0.0.1:${port}/ws/runner/3?runId=701&attempt=1`,
        ipcSocketPath: ipcSock,
        runId: 701,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token",
      });

      const startedAt = Date.now();
      // Far longer than the test timeout: only the close can end this run in time
      const exitCode = await runClaudeBridge({
        claudeCommand: process.execPath,
        claudeBaseArgs: ["--experimental-strip-types", mockClaudeScript],
        initialPrompt: "Generate a deck, then stop when asked",
        ipcSocketPath: ipcSock,
        sessionDir,
        resumed: false,
        idleExitMs: 60_000,
      });
      const elapsedMs = Date.now() - startedAt;

      await new Promise((r) => setTimeout(r, 150));
      await relay.close();
      browserWs.close();

      expect(sentClose).toBe(true);
      expect(exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(15_000);
      // The reply that was streaming when the close arrived ran to its end
      expect(replyText).toContain("スライドの生成が完了しました。");
      expect(fs.existsSync(path.join(sessionDir, "session.json"))).toBe(true);
      expect(coord.getSnapshot()!.state).toMatchObject({
        status: "finalizing",
        persistence: { sessionSaved: "saved" },
      });
      expect(errorCodes).toEqual(["run_closing"]);
      expect(lateAckStages).toEqual(["do_accepted"]);
    } finally {
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs standalone cleanly when no relay IPC socket exists and redacts JWT tokens", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-standalone-"));
    const sessionDir = path.join(tmpDir, "claude-session");
    const mockClaudeScript = path.resolve(import.meta.dirname, "../runner/mock-claude.ts");

    try {
      const exitCode = await runClaudeBridge({
        claudeCommand: process.execPath,
        claudeBaseArgs: ["--experimental-strip-types", mockClaudeScript],
        initialPrompt: "Standalone slide run",
        ipcSocketPath: path.join(tmpDir, "nonexistent.sock"),
        sessionDir,
        resumed: false,
        idleExitMs: 0,
      });

      expect(exitCode).toBe(0);
      expect(fs.existsSync(path.join(sessionDir, "session.json"))).toBe(true);
      expect(fs.existsSync(path.join(sessionDir, "..", "slide-output", "slides.jsx"))).toBe(true);
      const dummyJwt = [
        "eyJhbGciOiJSUzI1NiIsImtpZCI6IjEifQ",
        "eyJzdWIiOiJ0ZXN0In0",
        "c2lnbmF0dXJlMTIzNDU",
      ].join(".");
      expect(redactSensitiveText(`oidc ${dummyJwt}`)).toBe("oidc [REDACTED]");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
