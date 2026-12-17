import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vite-plus/test";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import {
  composeFirstTurn,
  runPiBridge,
  type BridgeToRelayMessage,
  type RelayToBridgeMessage,
} from "../runner/pi-bridge";
import { redactSensitiveText } from "../runner/redact";
import { startHostRelay } from "../runner/relay";
import * as v from "valibot";
import {
  DoToBrowserMessageSchema,
  SESSION_BYTES_HEADER,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
  type DoToBrowserMessage,
} from "../src/protocol";
import {
  ConversationCoordinator,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../src/session/conversation-do";
import {
  restoreSessionArchive,
  restoreSessionCheckpoint,
  sessionUrlFromWorkerWsUrl,
  type CheckpointEndpoint,
} from "../runner/session-checkpoint";
import { createSqliteStorage, runnerHeaders } from "./helpers/fake-do";

/** What gh-aw's prompt.txt holds: the task framing, never the user's instruction. */
const TASK_PROMPT = "# Generative Slide Agent Task (test)\n\n## User Instruction\n\nFollows below.";

function rawDataToUtf8(raw: RawData): string {
  return new TextDecoder().decode(Array.isArray(raw) ? Buffer.concat(raw) : raw);
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((r) => setTimeout(r, 10));
}

/** The user turns the mock Pi recorded in its session file, in order. */
function readUserTurns(sessionDir: string): string[] {
  const { id } = JSON.parse(fs.readFileSync(path.join(sessionDir, "session.json"), "utf8")) as {
    id: string;
  };
  const sessions = path.join(sessionDir, "sessions");
  const file = fs.readdirSync(sessions).find((name) => name.endsWith(`_${id}.jsonl`))!;
  return fs
    .readFileSync(path.join(sessions, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; message?: { role: string; content: string } })
    .filter((e) => e.type === "message" && e.message?.role === "user")
    .map((e) => e.message!.content);
}

interface FakeRelay {
  received: BridgeToRelayMessage[];
  send(msg: RelayToBridgeMessage): void;
  waitFor(match: (msg: BridgeToRelayMessage) => boolean): Promise<void>;
  dropBridge(): void;
  close(): Promise<void>;
}

/** A bare relay socket the test drives by hand, recording what the bridge sends it. */
async function startFakeRelay(socketPath: string): Promise<FakeRelay> {
  const received: BridgeToRelayMessage[] = [];
  let peer: net.Socket | null = null;
  const server = net.createServer((socket) => {
    peer = socket;
    createInterface({ input: socket }).on("line", (line) => {
      received.push(JSON.parse(line) as BridgeToRelayMessage);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    received,
    send(msg) {
      peer?.write(`${JSON.stringify(msg)}\n`);
    },
    waitFor: (match) => until(() => received.some(match)),
    dropBridge() {
      peer?.destroy();
    },
    close: () =>
      new Promise<void>((resolve) => {
        peer?.destroy();
        server.close(() => resolve());
      }),
  };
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
    storage: { sql, setAlarm() {} },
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
  // Stands in for the Worker's checkpoint route: the run comes from the URL instead of OIDC.
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const name of [SESSION_SHA256_HEADER, SESSION_BYTES_HEADER, SESSION_FORMAT_HEADER]) {
      const value = req.headers[name.toLowerCase()];
      if (typeof value === "string") headers.set(name, value);
    }
    const run = {
      repositoryId: coord.getState()?.repositoryId ?? "",
      runId: Number(url.searchParams.get("runId")),
      attempt: Number(url.searchParams.get("attempt")),
    };
    for (const [name, value] of Object.entries(runnerHeaders(run))) headers.set(name, value);
    const response = await coord.handleSessionRequest(
      new Request("https://do.internal/session", {
        method: req.method,
        headers,
        body: req.method === "PUT" ? Buffer.concat(chunks) : null,
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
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

describe("Phase 1 & 3 E2E: Browser <-> SQLite DO <-> Host Relay <-> Unix Socket <-> Pi Bridge <-> Pi (RPC mode)", () => {
  it("streams real incremental deltas, accepts mid-run follow-up with 3-stage ACK, redacts secrets, and resumes exact session in Run 2", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-poc-"));
    const sessionDir = path.join(tmpDir, "pi-session");
    // Run 2 is another runner: its session directory starts empty and is restored from the DO
    const sessionDir2 = path.join(tmpDir, "pi-session-2");
    const ipcSock1 = path.join(tmpDir, "relay-1.sock");
    const ipcSock2 = path.join(tmpDir, "relay-2.sock");
    const mockPiScript = path.resolve(import.meta.dirname, "../runner/mock-pi.ts");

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

      const runnerUrl1 = `ws://127.0.0.1:${port}/ws/runner/1?runId=501&attempt=1`;
      const relay1 = await startHostRelay({
        workerWsUrl: runnerUrl1,
        ipcSocketPath: ipcSock1,
        runId: 501,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token",
        session: {
          dir: sessionDir,
          endpoint: {
            url: sessionUrlFromWorkerWsUrl(runnerUrl1),
            getOidcToken: async () => "test-oidc-token",
          },
        },
      });

      const exitCode1 = await runPiBridge({
        piCommand: process.execPath,
        piBaseArgs: ["--experimental-strip-types", mockPiScript],
        taskPrompt: TASK_PROMPT,
        ipcSocketPath: ipcSock1,
        sessionDir,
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

      // The instruction came through the relay, not the workflow: Pi's first turn is the task
      // prompt plus it, it was sent once, and it went through all three ACK stages
      expect(readUserTurns(sessionDir)).toEqual([
        `${TASK_PROMPT}\n\nCreate architecture deck (secret ${dummyGhToken})`,
        "[Viewer context: slide 1 of 2]\n\nAdd a summary callout on slide 2",
      ]);
      expect(coord.getSnapshot()!.chatMessages.find((m) => m.id === "init-1")?.ackStage).toBe(
        "model_accepted",
      );

      // Verify secret redaction & no internal thinking leakage (Spec §5.3 & §16)
      const allSerialized = JSON.stringify(browserEvents);
      expect(allSerialized).not.toContain(dummyGhToken);
      expect(allSerialized).not.toContain("INTERNAL_THINKING_MUST_NOT_LEAK");
      expect(redactSensitiveText(`token ${dummyAnthropicKey}`)).toBe("token [REDACTED]");

      // Confirm Run 1 completion & checkpoint saved
      const sessionJsonPath = path.join(sessionDir, "session.json");
      expect(fs.existsSync(sessionJsonPath)).toBe(true);
      const savedSession = JSON.parse(fs.readFileSync(sessionJsonPath, "utf8")) as { id: string };

      // The relay uploaded the session before reporting the run complete; it becomes the
      // checkpoint once GitHub reports the workflow succeeded
      expect(coord.getSnapshot()!.state).toMatchObject({
        status: "finalizing",
        lastCheckpoint: null,
        pendingCheckpoint: { run: { runId: 501 } },
        persistence: { sessionSaved: "pending" },
      });
      coord.reconcileCompletedRun(501, 1, "success");
      expect(coord.getSnapshot()!.state).toMatchObject({
        lastCheckpoint: { run: { runId: 501 } },
        persistence: { sessionSaved: "saved" },
      });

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

      const runnerUrl2 = `ws://127.0.0.1:${port}/ws/runner/1?runId=502&attempt=1`;
      // The workflow's restore step, before the bridge starts
      await expect(
        restoreSessionCheckpoint(sessionDir2, {
          url: sessionUrlFromWorkerWsUrl(runnerUrl2),
          getOidcToken: async () => "test-oidc-token-2",
        }),
      ).resolves.toBe("restored");
      const relay2 = await startHostRelay({
        workerWsUrl: runnerUrl2,
        ipcSocketPath: ipcSock2,
        runId: 502,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token-2",
      });

      const exitCode2 = await runPiBridge({
        piCommand: process.execPath,
        piBaseArgs: ["--experimental-strip-types", mockPiScript],
        taskPrompt: TASK_PROMPT,
        ipcSocketPath: ipcSock2,
        sessionDir: sessionDir2,
        idleExitMs: 250,
      });

      await new Promise((r) => setTimeout(r, 150));
      await relay2.close();
      browserWs.close();

      expect(exitCode2).toBe(0);
      // Verify same exact session UUID was preserved and prior history was restored!
      const savedAfterRun2 = JSON.parse(
        fs.readFileSync(path.join(sessionDir2, "session.json"), "utf8"),
      ) as { id: string };
      expect(savedAfterRun2.id).toBe(savedSession.id);
      expect(run2Texts.join("")).toContain("前回の会話");
      // The resumed run's first instruction also came through the relay
      expect(readUserTurns(sessionDir2)).toEqual([
        ...readUserTurns(sessionDir),
        `${TASK_PROMPT}\n\nContinue from previous session`,
      ]);
    } finally {
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles a live interrupt via Pi's abort, reports stopped+resumable, and accepts a follow-up prompt in the same session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-int-"));
    const sessionDir = path.join(tmpDir, "pi-session");
    const ipcSock = path.join(tmpDir, "relay-int.sock");
    const mockPiScript = path.resolve(import.meta.dirname, "../runner/mock-pi.ts");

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
          // Immediately send a fresh direction in the SAME running Pi session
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

      const exitCode = await runPiBridge({
        piCommand: process.execPath,
        piBaseArgs: ["--experimental-strip-types", mockPiScript],
        taskPrompt: TASK_PROMPT,
        ipcSocketPath: ipcSock,
        sessionDir,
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

  it("ends a live run when the browser asks: Pi finishes its reply and exits, the checkpoint is saved, and later input is refused", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-close-"));
    const sessionDir = path.join(tmpDir, "pi-session");
    const ipcSock = path.join(tmpDir, "relay-close.sock");
    const mockPiScript = path.resolve(import.meta.dirname, "../runner/mock-pi.ts");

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

      const runnerUrl = `ws://127.0.0.1:${port}/ws/runner/3?runId=701&attempt=1`;
      const relay = await startHostRelay({
        workerWsUrl: runnerUrl,
        ipcSocketPath: ipcSock,
        runId: 701,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token",
        session: {
          dir: sessionDir,
          endpoint: {
            url: sessionUrlFromWorkerWsUrl(runnerUrl),
            getOidcToken: async () => "test-oidc-token",
          },
        },
      });

      const startedAt = Date.now();
      // Far longer than the test timeout: only the close can end this run in time
      const exitCode = await runPiBridge({
        piCommand: process.execPath,
        piBaseArgs: ["--experimental-strip-types", mockPiScript],
        taskPrompt: TASK_PROMPT,
        ipcSocketPath: ipcSock,
        sessionDir,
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
        persistence: { sessionSaved: "pending" },
      });
      expect(errorCodes).toEqual(["run_closing"]);
      expect(lateAckStages).toEqual(["do_accepted"]);
    } finally {
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("holds input sent before the bridge starts, then delivers the run's instruction first and once", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-early-"));
    const sessionDir = path.join(tmpDir, "pi-session");
    const ipcSock = path.join(tmpDir, "relay-early.sock");
    const mockPiScript = path.resolve(import.meta.dirname, "../runner/mock-pi.ts");

    const { coord, server, wss } = createRealSqliteDoServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      coord.init({
        repositoryId: "repo-early",
        issueNumber: 4,
        issueUrl: null,
        title: "Early input",
        targetRepos: [],
      });
      coord.reserveDispatch("init-early");
      coord.registerDispatchedRun({
        runRef: { repositoryId: "repo-early", runId: 801, attempt: 1 },
        initialPromptMessageId: "init-early",
        initialPromptText: "Build the first deck",
      });

      const browserWs = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/4`);
      await new Promise<void>((resolve) => browserWs.once("open", resolve));

      // The relay connects in pre-agent-steps, long before the agent step starts the bridge
      const relay = await startHostRelay({
        workerWsUrl: `ws://127.0.0.1:${port}/ws/runner/4?runId=801&attempt=1`,
        ipcSocketPath: ipcSock,
        runId: 801,
        attempt: 1,
        getOidcToken: async () => "test-oidc-token",
      });
      await until(() => coord.getSnapshot()!.state.runnerConnection === "online");

      // The DO forwards this (and the queued instruction) at once, to a relay with no bridge yet
      browserWs.send(
        JSON.stringify({ type: "input", messageId: "early-1", text: "Then add a closing slide" }),
      );
      await until(() => coord.getSnapshot()!.chatMessages.some((m) => m.id === "early-1"));

      const exitCode = await runPiBridge({
        piCommand: process.execPath,
        piBaseArgs: ["--experimental-strip-types", mockPiScript],
        taskPrompt: TASK_PROMPT,
        ipcSocketPath: ipcSock,
        sessionDir,
        idleExitMs: 300,
        instructionTimeoutMs: 5000,
      });

      await new Promise((r) => setTimeout(r, 150));
      await relay.close();
      browserWs.close();

      expect(exitCode).toBe(0);
      expect(readUserTurns(sessionDir)).toEqual([
        `${TASK_PROMPT}\n\nBuild the first deck`,
        "Then add a closing slide",
      ]);
      expect(
        coord
          .getSnapshot()!
          .chatMessages.filter((m) => m.role === "user")
          .map((m) => [m.id, m.ackStage]),
      ).toEqual([
        ["init-early", "model_accepted"],
        ["early-1", "model_accepted"],
      ]);
    } finally {
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Pi Bridge: the run's instruction arrives through the relay", () => {
  const mockPiScript = path.resolve(import.meta.dirname, "../runner/mock-pi.ts");

  const withBridge = async (
    run: (ctx: {
      relay: FakeRelay;
      sessionDir: string;
      startBridge: (opts?: { instructionTimeoutMs?: number }) => Promise<number>;
    }) => Promise<void>,
  ) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-bridge-"));
    const sessionDir = path.join(tmpDir, "pi-session");
    const ipcSocketPath = path.join(tmpDir, "relay.sock");
    const relay = await startFakeRelay(ipcSocketPath);
    try {
      await run({
        relay,
        sessionDir,
        startBridge: (opts) =>
          runPiBridge({
            piCommand: process.execPath,
            piBaseArgs: ["--experimental-strip-types", mockPiScript],
            taskPrompt: TASK_PROMPT,
            ipcSocketPath,
            sessionDir,
            idleExitMs: 0,
            instructionTimeoutMs: opts?.instructionTimeoutMs ?? 10_000,
          }),
      });
    } finally {
      await relay.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  it("says hello and starts no turn until the instruction arrives, then makes it Pi's first turn", async () => {
    await withBridge(async ({ relay, sessionDir, startBridge }) => {
      const bridge = startBridge();
      await relay.waitFor((m) => m.type === "hello");
      await new Promise((r) => setTimeout(r, 300));
      // Pi was not even started (the bridge creates Pi's session directory when it starts it)
      expect(relay.received).toEqual([{ type: "hello", resumed: false }]);
      expect(fs.existsSync(path.join(sessionDir, "sessions"))).toBe(false);

      relay.send({
        type: "input",
        messageId: "m-1",
        text: "Make a deck about relays",
        viewContext: { slideIndex: 1, slideCount: 3 },
      });
      await relay.waitFor((m) => m.type === "complete");
      relay.send({ type: "complete.ack" });

      expect(await bridge).toBe(0);
      expect(readUserTurns(sessionDir)).toEqual([
        `${TASK_PROMPT}\n\n[Viewer context: slide 2 of 3]\n\nMake a deck about relays`,
      ]);
      expect(relay.received.filter((m) => m.type === "input.ack")).toEqual([
        { type: "input.ack", messageId: "m-1", stage: "runner_accepted" },
        { type: "input.ack", messageId: "m-1", stage: "model_accepted" },
      ]);
      expect(relay.received.at(-1)).toMatchObject({ type: "complete", exitCode: 0 });
      // The final JSX is also staged for the Actions artifact fallback
      expect(
        fs.readFileSync(path.join(sessionDir, "..", "slide-output", "slides.jsx"), "utf8"),
      ).toContain("<Deck");
    });
  });

  it("fails the run, without starting Pi, when no instruction arrives in time", async () => {
    await withBridge(async ({ relay, sessionDir, startBridge }) => {
      await expect(startBridge({ instructionTimeoutMs: 200 })).rejects.toThrow(
        "No instruction arrived through the relay within 200 ms, so Pi was not started.",
      );
      await relay.waitFor((m) => m.type === "error");
      expect(relay.received).toEqual([
        { type: "hello", resumed: false },
        {
          type: "error",
          code: "instruction_timeout",
          message: expect.stringContaining("a run started by hand has none"),
        },
      ]);
      expect(fs.existsSync(path.join(sessionDir, "sessions"))).toBe(false);
    });
  });

  it("answers an interrupt before the instruction without starting Pi, and fails if the run is ended first", async () => {
    await withBridge(async ({ relay, sessionDir, startBridge }) => {
      const bridge = startBridge();
      await relay.waitFor((m) => m.type === "hello");
      relay.send({ type: "interrupt", commandId: "c-1" });
      await relay.waitFor((m) => m.type === "interrupt.ack");
      relay.send({ type: "shutdown" });

      await expect(bridge).rejects.toThrow("The run was ended before its instruction arrived");
      await relay.waitFor((m) => m.type === "error");
      expect(relay.received.slice(1)).toEqual([
        {
          type: "interrupt.ack",
          commandId: "c-1",
          stopped: false,
          resumable: false,
          detail: "Pi has not started: the run's instruction has not arrived yet",
        },
        { type: "error", code: "run_closed", message: expect.stringContaining("not started") },
      ]);
      expect(fs.existsSync(path.join(sessionDir, "sessions"))).toBe(false);
    });
  });

  it("fails the run when the relay goes away before the instruction", async () => {
    await withBridge(async ({ relay, startBridge }) => {
      const bridge = startBridge();
      await relay.waitFor((m) => m.type === "hello");
      relay.dropBridge();
      await expect(bridge).rejects.toThrow(
        "The relay disconnected before the run's instruction arrived",
      );
    });
  });

  it("refuses to run without a relay socket: there is no other way to get an instruction", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-norelay-"));
    const sessionDir = path.join(tmpDir, "pi-session");
    try {
      await expect(
        runPiBridge({
          piCommand: process.execPath,
          piBaseArgs: ["--experimental-strip-types", mockPiScript],
          taskPrompt: TASK_PROMPT,
          ipcSocketPath: path.join(tmpDir, "nonexistent.sock"),
          sessionDir,
        }),
      ).rejects.toThrow(/^No relay socket at .*nonexistent\.sock: a run receives its instruction/);
      expect(fs.existsSync(path.join(sessionDir, "sessions"))).toBe(false);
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

  it("puts the task prompt ahead of the first instruction", () => {
    expect(composeFirstTurn("Task\n\n", "Do it")).toBe("Task\n\nDo it");
    expect(composeFirstTurn("", "Do it")).toBe("Do it");
  });
});

/** A browser socket that only records what the DO sends it. */
class WsAdapterProbe implements WebSocketLike {
  sent: string[] = [];
  private attachment: unknown = null;
  send(message: string) {
    this.sent.push(message);
  }
  close() {}
  serializeAttachment(value: unknown) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

describe("Host relay: saving the session checkpoint when Pi exits", () => {
  const SESSION_ID = "6f1c1e9e-3d0a-4b8e-9a77-0c1d2e3f4a5b";

  /** A dispatched run 801 with its relay up and a hand-driven bridge connected to it. */
  async function relayWithBridge(endpoint: CheckpointEndpoint, saveTimeoutMs?: number) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-relay-save-"));
    const sessionDir = path.join(tmpDir, "pi");
    fs.mkdirSync(path.join(sessionDir, "sessions"), { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, "session.json"),
      JSON.stringify({ version: 1, engine: "pi", id: SESSION_ID }),
    );
    fs.writeFileSync(path.join(sessionDir, "sessions", `t_${SESSION_ID}.jsonl`), "{}\n");
    const { coord, server, wss } = createRealSqliteDoServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    coord.init({
      repositoryId: "repo-save",
      issueNumber: 8,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    coord.reserveDispatch("m-1");
    coord.registerDispatchedRun({
      runRef: { repositoryId: "repo-save", runId: 801, attempt: 1 },
      initialPromptMessageId: "m-1",
      initialPromptText: "x",
    });
    const ipcSocketPath = path.join(tmpDir, "relay.sock");
    const relay = await startHostRelay({
      workerWsUrl: `ws://127.0.0.1:${port}/ws/runner/8?runId=801&attempt=1`,
      ipcSocketPath,
      runId: 801,
      attempt: 1,
      getOidcToken: async () => "t",
      session: { dir: sessionDir, endpoint },
      saveTimeoutMs,
    });
    const bridge = net.createConnection(ipcSocketPath);
    await new Promise<void>((resolve) => bridge.once("connect", resolve));
    const fromRelay: RelayToBridgeMessage[] = [];
    createInterface({ input: bridge }).on("line", (l) => fromRelay.push(JSON.parse(l)));
    const send = (msg: BridgeToRelayMessage) => bridge.write(`${JSON.stringify(msg)}\n`);
    send({ type: "hello", sessionId: SESSION_ID, resumed: true });
    await until(() => coord.getState()!.status === "running");
    /** Pi takes the run's instruction: from then on its session is worth saving. */
    const piTookInstruction = () =>
      send({ type: "input.ack", messageId: "m-1", stage: "model_accepted" });
    const cleanup = async () => {
      bridge.destroy();
      wss.close();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    };
    // The relay's socket server closes only once the bridge has gone, as a real bridge does on exit
    const bridgeExits = () => bridge.destroy();
    return {
      coord,
      relay,
      send,
      fromRelay,
      sessionDir,
      cleanup,
      bridgeExits,
      piTookInstruction,
    };
  }

  it("saves nothing when Pi never took an instruction: its session is the one restored", async () => {
    let uploads = 0;
    const h = await relayWithBridge({
      url: "http://checkpoint.invalid/session",
      getOidcToken: async () => "t",
      fetchFn: async () => {
        uploads++;
        return Response.json({ ok: true });
      },
    });
    try {
      h.send({ type: "complete", exitCode: 1, sessionId: SESSION_ID, finalJsx: "" });
      await until(() => h.fromRelay.some((m) => m.type === "complete.ack"));
      await until(() => h.coord.getState()!.status === "finalizing");
      expect(uploads).toBe(0);
      expect(h.coord.getState()!.persistence.sessionSaved).toBe("none");
      h.bridgeExits();
      await h.relay.close();
    } finally {
      await h.cleanup();
    }
  });

  it("keeps the deck the run streamed when the bridge reports no final JSX", async () => {
    const h = await relayWithBridge({
      url: "http://checkpoint.invalid/session",
      getOidcToken: async () => "t",
      fetchFn: async () => Response.json({ ok: true }),
    });
    try {
      h.send({ type: "jsx.reset", revision: 1 });
      h.send({ type: "jsx.delta", text: "<Deck>kept</Deck>", revision: 1 });
      await until(() => h.coord.getSnapshot()!.jsx === "<Deck>kept</Deck>");
      // A reply that failed before it opened a block has nothing of its own to report
      h.send({ type: "complete", exitCode: 0, sessionId: SESSION_ID, finalJsx: "" });
      await until(() => h.coord.getState()!.status === "finalizing");
      expect(h.coord.getSnapshot()!.jsx).toBe("<Deck>kept</Deck>");
      h.bridgeExits();
      await h.relay.close();
    } finally {
      await h.cleanup();
    }
  });

  it("still completes the run when the checkpoint is not saved, and says why", async () => {
    const h = await relayWithBridge({
      url: "http://checkpoint.invalid/session",
      getOidcToken: async () => "t",
      fetchFn: async () => new Response(null, { status: 503 }),
      attempts: 1,
    });
    try {
      const browser = new WsAdapterProbe();
      h.coord.attachSocket(browser, { role: "browser", connectedAt: "" });
      h.piTookInstruction();
      h.send({ type: "complete", exitCode: 0, sessionId: SESSION_ID, finalJsx: "" });
      await until(() => h.fromRelay.some((m) => m.type === "complete.ack"));
      await until(() => h.coord.getState()!.status === "finalizing");
      expect(h.coord.getState()).toMatchObject({
        lastCheckpoint: null,
        persistence: { sessionSaved: "failed" },
      });
      const bundle = browser.sent.join("\n");
      expect(bundle).toContain('"code":"session_checkpoint_not_saved"');
      expect(bundle).toContain("The Worker refused the session checkpoint (503)");
      h.bridgeExits();
      await h.relay.close();
    } finally {
      await h.cleanup();
    }
  });

  it("reads the session at once, so files rewritten afterwards do not change what is saved", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const uploaded: Uint8Array[] = [];
    const h = await relayWithBridge({
      url: "http://checkpoint.invalid/session",
      getOidcToken: async () => "t",
      fetchFn: (async (_url: string, init: RequestInit) => {
        uploaded.push(new Uint8Array(init.body as Uint8Array));
        await held;
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    try {
      h.piTookInstruction();
      h.send({ type: "complete", exitCode: 0, sessionId: SESSION_ID, finalJsx: "" });
      await until(() => uploaded.length === 1);
      // gh-aw's redaction rewriting the transcript once the agent step is over
      fs.writeFileSync(path.join(h.sessionDir, "sessions", `t_${SESSION_ID}.jsonl`), "***\n");
      // close() waits for the save in progress before going away
      let closed = false;
      const closing = h.relay.close().then(() => (closed = true));
      await new Promise((r) => setTimeout(r, 50));
      expect(closed).toBe(false);
      release();
      await until(() => h.fromRelay.some((m) => m.type === "complete.ack"));
      h.bridgeExits();
      await closing;
      const restored = path.join(h.sessionDir, "..", "restored");
      restoreSessionArchive(uploaded[0]!, restored);
      expect(
        fs.readFileSync(path.join(restored, "sessions", `t_${SESSION_ID}.jsonl`), "utf8"),
      ).toBe("{}\n");
    } finally {
      await h.cleanup();
    }
  });

  it("stops waiting for a save that never ends once its time is up", async () => {
    const h = await relayWithBridge(
      {
        url: "http://checkpoint.invalid/session",
        getOidcToken: async () => "t",
        fetchFn: () => new Promise<Response>(() => {}),
      },
      30,
    );
    try {
      h.piTookInstruction();
      h.send({ type: "complete", exitCode: 0, sessionId: SESSION_ID, finalJsx: "" });
      await new Promise((r) => setTimeout(r, 10));
      h.bridgeExits();
      await h.relay.close();
      expect(h.fromRelay.some((m) => m.type === "complete.ack")).toBe(false);
    } finally {
      await h.cleanup();
    }
  });
});
