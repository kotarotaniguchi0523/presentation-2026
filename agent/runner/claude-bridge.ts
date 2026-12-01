import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import * as v from "valibot";
import type { ViewContext } from "../src/protocol";
import { createUiJsxSplitter } from "../src/slides/fence-splitter";
import { formatSlideDeckPrompt } from "../src/slides/schema";

const SessionIdSchema = v.pipe(v.string(), v.uuid());

/**
 * How long a relayed run keeps Claude waiting for follow-up input after a reply. The whole repo's
 * durable workflow queue waits behind it, so it is short; the browser can also end it at once.
 */
const DEFAULT_IDLE_EXIT_MS = 45_000;

const SessionSelectorFileSchema = v.object({
  version: v.literal(1),
  engine: v.literal("claude"),
  id: SessionIdSchema,
});

export type BridgeToRelayMessage =
  | { type: "hello"; sessionId?: string; resumed: boolean }
  | { type: "text.delta"; text: string; revision: number }
  | { type: "jsx.reset"; revision: number; reason?: string }
  | { type: "jsx.delta"; text: string; revision: number }
  | { type: "input.ack"; messageId: string; stage: "runner_accepted" | "model_accepted" }
  | {
      type: "interrupt.ack";
      commandId: string;
      stopped: boolean;
      resumable: boolean;
      detail?: string;
    }
  | { type: "error"; message: string; code?: string }
  | {
      type: "complete";
      exitCode: number;
      sessionId?: string;
      sessionSaved: boolean;
      finalJsx: string;
    };

export type RelayToBridgeMessage =
  | { type: "input"; messageId: string; text: string; viewContext?: ViewContext }
  | { type: "interrupt"; commandId: string }
  | { type: "complete.ack" }
  | { type: "shutdown" };

export interface ClaudeBridgeOptions {
  claudeCommand: string;
  claudeBaseArgs?: string[];
  initialPrompt: string;
  /** Optional Unix Domain Socket path for host Relay. If absent/missing, runs standalone cleanly. */
  ipcSocketPath?: string;
  sessionDir: string;
  resumed: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  idleExitMs?: number;
  interruptTimeoutMs?: number;
  completeAckTimeoutMs?: number;
}

function readExistingSessionId(sessionDir: string): string | undefined {
  const file = path.join(sessionDir, "session.json");
  if (!fs.existsSync(file)) return undefined;
  const parsed = v.safeParse(SessionSelectorFileSchema, JSON.parse(fs.readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new Error("Invalid durable Claude session.json");
  }
  return parsed.output.id;
}

function writeSessionId(sessionDir: string, sessionId: string): void {
  if (!v.safeParse(SessionIdSchema, sessionId).success) {
    throw new Error(`Refusing to save non-UUID Claude session ID: ${sessionId}`);
  }
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const file = path.join(sessionDir, "session.json");
  const tmp = path.join(sessionDir, `session-${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, engine: "claude", id: sessionId })}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  fs.renameSync(tmp, file);
}

export function formatPromptWithContext(text: string, viewContext?: ViewContext): string {
  if (!viewContext) return text;
  const ctxLines = [
    `[Viewer context: slide ${viewContext.slideIndex + 1} of ${Math.max(1, viewContext.slideCount)}]`,
  ];
  if (viewContext.selectedNote) {
    ctxLines.push(`[Selected focus: ${viewContext.selectedNote}]`);
  }
  if (viewContext.layoutIssues && viewContext.layoutIssues.length > 0) {
    ctxLines.push("[Browser layout measurement (fix these visual issues):]");
    for (const issue of viewContext.layoutIssues) {
      ctxLines.push(`- Slide ${issue.slideIndex + 1} (${issue.kind}): ${issue.message}`);
    }
  }
  return `${ctxLines.join("\n")}\n\n${text}`;
}

function buildStreamJsonUserLine(content: string): string {
  return JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content,
    },
  });
}

function extractTextFromAssistantBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      // Explicitly skip "thinking" / internal reasoning blocks (Spec §5.3)
      out += (block as { text: string }).text;
    }
  }
  return out;
}

function signalProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // fallback to direct child signal
    }
  }
  child.kill(signal);
}

async function connectOptionalIpc(socketPath: string | undefined): Promise<net.Socket | null> {
  if (!socketPath || !fs.existsSync(socketPath)) {
    return null;
  }
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

/**
 * Runs inside the AWF sandbox (without OIDC credentials).
 * Spawns Claude Code in bidirectional stream-json mode and bridges NDJSON messages
 * to the trusted host Relay over a scoped Unix Domain Socket (or runs standalone if no relay is active).
 */
export async function runClaudeBridge(options: ClaudeBridgeOptions): Promise<number> {
  const existingSessionId = readExistingSessionId(options.sessionDir);
  if (options.resumed && !existingSessionId) {
    throw new Error(
      "GH_AW_DURABLE_RESUMED=true but restored session.json is missing; refusing to start an unrelated conversation",
    );
  }

  let activeSessionId = existingSessionId;
  let revision = 0;
  let accumulatedJsx = "";
  let sawPartialForTurn = false;
  let turnInProgress = true;
  let stdinEnded = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let interruptTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingModelAckQueue: Array<{ messageId: string; expectedText: string }> = [];
  let pendingInterruptCommandId: string | null = null;
  let resolveCompleteAck: (() => void) | null = null;

  const ipc = await connectOptionalIpc(options.ipcSocketPath);
  const standalone = ipc === null;

  const sendToRelay = (msg: BridgeToRelayMessage): void => {
    if (ipc && !ipc.destroyed && ipc.writable) {
      ipc.write(`${JSON.stringify(msg)}\n`);
    }
  };

  let splitter = createUiJsxSplitter({
    onText(text) {
      sendToRelay({ type: "text.delta", text, revision });
    },
    onUiOpen(blockIndex) {
      revision = Math.max(revision + 1, blockIndex + 1);
      accumulatedJsx = "";
      sendToRelay({ type: "jsx.reset", revision, reason: "ui_block_opened" });
    },
    onUiDelta(text) {
      accumulatedJsx += text;
      sendToRelay({ type: "jsx.delta", text, revision });
    },
    onUiClose() {
      // UI block closed; final JSX accumulated in `accumulatedJsx`
    },
  });

  const resetSplitterForNextTurn = () => {
    splitter.end();
    splitter = createUiJsxSplitter({
      onText(text) {
        sendToRelay({ type: "text.delta", text, revision });
      },
      onUiOpen() {
        revision += 1;
        accumulatedJsx = "";
        sendToRelay({ type: "jsx.reset", revision, reason: "revision_update" });
      },
      onUiDelta(text) {
        accumulatedJsx += text;
        sendToRelay({ type: "jsx.delta", text, revision });
      },
      onUiClose() {
        // complete
      },
    });
  };

  const args: string[] = [
    ...(options.claudeBaseArgs ?? []),
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--replay-user-messages",
    "--verbose",
    "--append-system-prompt",
    formatSlideDeckPrompt(),
  ];

  if (activeSessionId) {
    args.push("--resume", activeSessionId);
  }

  // Strip GitHub OIDC credentials defensively from child env even if run outside AWF
  const childEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    CLAUDE_CONFIG_DIR: options.sessionDir,
  };
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete childEnv.GITHUB_TOKEN;

  // Run in its own process group so SIGINT reaches child tool subprocesses too
  const child: ChildProcessWithoutNullStreams = spawn(options.claudeCommand, args, {
    cwd: options.cwd ?? process.cwd(),
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  sendToRelay({ type: "hello", sessionId: activeSessionId, resumed: options.resumed });

  // Claude finishes what it was given and exits once stdin ends; nothing may be written after.
  const endStdin = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    child.stdin.end();
  };

  const scheduleIdleExit = () => {
    if (idleTimer) clearTimeout(idleTimer);
    const ms = options.idleExitMs ?? (standalone ? 0 : DEFAULT_IDLE_EXIT_MS);
    if (ms <= 0) {
      endStdin();
      return;
    }
    idleTimer = setTimeout(() => {
      if (!turnInProgress) {
        endStdin();
      }
    }, ms);
  };

  const cancelIdleExit = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const clearInterruptTimer = () => {
    if (interruptTimer) {
      clearTimeout(interruptTimer);
      interruptTimer = null;
    }
  };

  // Send initial prompt as stream-json user message
  child.stdin.write(`${buildStreamJsonUserLine(options.initialPrompt)}\n`);

  // Handle inbound commands from host Relay over Unix socket (when relay is connected)
  const ipcRl = ipc ? createInterface({ input: ipc, crlfDelay: Infinity }) : null;
  ipcRl?.on("line", (line) => {
    if (!line.trim()) return;
    let msg: RelayToBridgeMessage;
    try {
      msg = JSON.parse(line) as RelayToBridgeMessage;
    } catch {
      return;
    }

    if (msg.type === "complete.ack") {
      resolveCompleteAck?.();
      resolveCompleteAck = null;
      return;
    }

    if (msg.type === "input") {
      if (stdinEnded) {
        sendToRelay({
          type: "error",
          code: "run_closing",
          message: "This run is ending and did not take the instruction; send it again to continue",
        });
        return;
      }
      cancelIdleExit();
      turnInProgress = true;
      sendToRelay({ type: "input.ack", messageId: msg.messageId, stage: "runner_accepted" });
      const formatted = formatPromptWithContext(msg.text, msg.viewContext);
      pendingModelAckQueue.push({ messageId: msg.messageId, expectedText: formatted });
      child.stdin.write(`${buildStreamJsonUserLine(formatted)}\n`);
    } else if (msg.type === "interrupt") {
      pendingInterruptCommandId = msg.commandId;
      clearInterruptTimer();
      if (child.exitCode !== null || child.killed) {
        sendToRelay({
          type: "interrupt.ack",
          commandId: msg.commandId,
          stopped: true,
          resumable: false,
          detail: "Claude process already exited",
        });
        pendingInterruptCommandId = null;
      } else {
        signalProcessGroup(child, "SIGINT");
        const timeoutMs = options.interruptTimeoutMs ?? 5000;
        interruptTimer = setTimeout(() => {
          if (pendingInterruptCommandId === msg.commandId) {
            sendToRelay({
              type: "interrupt.ack",
              commandId: msg.commandId,
              stopped: false,
              resumable: Boolean(activeSessionId),
              detail:
                "Interrupt timed out waiting for Claude confirmation; use workflow cancel if stuck",
            });
            pendingInterruptCommandId = null;
          }
        }, timeoutMs);
      }
    } else if (msg.type === "shutdown") {
      cancelIdleExit();
      endStdin();
    }
  });

  // Parse Claude Code stdout stream-json line by line
  const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutRl.on("line", (line) => {
    if (!line.trim()) return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Capture exact session UUID on init or any event carrying session_id
    if (typeof ev.session_id === "string" && v.is(SessionIdSchema, ev.session_id)) {
      if (!activeSessionId) {
        activeSessionId = ev.session_id;
        try {
          writeSessionId(options.sessionDir, activeSessionId);
        } catch (err) {
          sendToRelay({
            type: "error",
            code: "session_save_error",
            message: err instanceof Error ? err.message : "Failed to persist session.json",
          });
        }
      }
    }

    // 1. Streaming partial token deltas (--include-partial-messages)
    if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
      const inner = ev.event as Record<string, unknown>;
      if (inner.type === "content_block_delta" && inner.delta && typeof inner.delta === "object") {
        const delta = inner.delta as Record<string, unknown>;
        if (
          delta.type === "text_delta" &&
          typeof delta.text === "string" &&
          delta.text.length > 0
        ) {
          sawPartialForTurn = true;
          splitter.write(delta.text);
        }
      }
      return;
    }

    // 2. Finalized assistant snapshot — emit ONLY if partial deltas were not streamed (no duplication, Spec §6.1)
    if (ev.type === "assistant" && ev.message && typeof ev.message === "object") {
      if (!sawPartialForTurn) {
        const text = extractTextFromAssistantBlocks((ev.message as { content?: unknown }).content);
        if (text) splitter.write(text);
      }
      return;
    }

    // 3. Replayed user message (--replay-user-messages) confirms model/CLI ingestion (Stage 3 ACK)
    if (ev.type === "user" && ev.message && typeof ev.message === "object") {
      const content = (ev.message as { content?: unknown }).content;
      const echoedText = typeof content === "string" ? content : "";
      const matchIdx = pendingModelAckQueue.findIndex(
        (item) => !echoedText || item.expectedText === echoedText,
      );
      if (matchIdx >= 0) {
        const [acked] = pendingModelAckQueue.splice(matchIdx, 1);
        if (acked) {
          sendToRelay({
            type: "input.ack",
            messageId: acked.messageId,
            stage: "model_accepted",
          });
        }
      }
      return;
    }

    // 4. Turn completion or interrupt result
    if (ev.type === "result") {
      resetSplitterForNextTurn();
      sawPartialForTurn = false;
      turnInProgress = false;

      if (ev.subtype === "interrupted" && pendingInterruptCommandId) {
        clearInterruptTimer();
        sendToRelay({
          type: "interrupt.ack",
          commandId: pendingInterruptCommandId,
          stopped: true,
          resumable: true,
          detail: "Active turn interrupted; session remains resumable for follow-up input",
        });
        pendingInterruptCommandId = null;
      }

      if (ev.is_error === true && typeof ev.result === "string") {
        sendToRelay({ type: "error", code: "claude_turn_error", message: ev.result });
      }

      scheduleIdleExit();
    }
  });

  // Never forward raw stderr to browsers; keep stderr local to runner diagnostics
  child.stderr.on("data", () => {
    // intentionally not forwarded to browser stream (Spec §5.3)
  });

  const exitCode = await new Promise<number>((resolve) => {
    child.once("error", (err) => {
      sendToRelay({ type: "error", code: "claude_spawn_error", message: err.message });
      resolve(1);
    });
    child.once("close", (code, signal) => {
      cancelIdleExit();
      clearInterruptTimer();
      splitter.end();
      if (pendingInterruptCommandId) {
        sendToRelay({
          type: "interrupt.ack",
          commandId: pendingInterruptCommandId,
          stopped: true,
          resumable: Boolean(activeSessionId),
          detail: signal
            ? `Claude process stopped by ${signal}`
            : `Claude process exited with code ${code ?? 0}`,
        });
        pendingInterruptCommandId = null;
      }
      resolve(code ?? (signal ? 130 : 0));
    });
  });

  const sessionSaved = Boolean(
    activeSessionId && fs.existsSync(path.join(options.sessionDir, "session.json")),
  );

  if (ipc && !ipc.destroyed) {
    const ackWait = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolveCompleteAck = null;
        resolve();
      }, options.completeAckTimeoutMs ?? 2000);
      resolveCompleteAck = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    sendToRelay({
      type: "complete",
      exitCode,
      sessionId: activeSessionId,
      sessionSaved,
      finalJsx: accumulatedJsx,
    });

    await ackWait;
    ipcRl?.close();
    await new Promise<void>((resolve) => {
      if (ipc.destroyed) resolve();
      else ipc.end(() => resolve());
    });
  }

  // Persist final JSX to an artifact-staging path for optional Actions Artifact fallback
  if (accumulatedJsx.trim()) {
    try {
      const outDir = path.join(options.sessionDir, "..", "slide-output");
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(outDir, "slides.jsx"), accumulatedJsx, "utf8");
    } catch {
      // non-fatal diagnostic staging
    }
  }

  return exitCode;
}
