import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ViewContext } from "../src/protocol";
import { createUiJsxSplitter } from "../src/slides/fence-splitter";
import { formatSlideDeckPrompt } from "../src/slides/schema";
import { readJsonLines } from "./jsonl";
import {
  PI_SESSIONS_DIR,
  findSessionFile,
  readSessionId,
  writeSessionId,
} from "./session-checkpoint";

/**
 * How long a relayed run keeps Pi waiting for follow-up input after a reply. The conversation
 * cannot start its next run until this one ends, so it is short; the browser can also end it at
 * once.
 */
const DEFAULT_IDLE_EXIT_MS = 45_000;

/**
 * How long the bridge waits, after Pi exits, for the relay to save the session checkpoint and
 * report the run complete. The agent step ends when the bridge does, and gh-aw then rewrites the
 * session files, so the relay reads them first and only the upload happens within this time.
 */
const DEFAULT_COMPLETE_ACK_TIMEOUT_MS = 120_000;

/** How long Pi may take to start and name its session before the run fails. */
const DEFAULT_START_TIMEOUT_MS = 60_000;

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
      finalJsx: string;
    };

export type RelayToBridgeMessage =
  | { type: "input"; messageId: string; text: string; viewContext?: ViewContext }
  | { type: "interrupt"; commandId: string }
  | { type: "complete.ack" }
  | { type: "shutdown" };

/**
 * How long the bridge waits for the run's instruction from the relay before failing the run. The
 * DO sends it as soon as the bridge says hello, so only a broken relay path takes this long.
 */
const DEFAULT_INSTRUCTION_TIMEOUT_MS = 180_000;

export interface PiBridgeOptions {
  piCommand: string;
  /** Arguments ahead of the bridge's own (a script path when `piCommand` is node). */
  piBaseArgs?: string[];
  /** Arguments after the bridge's own: model, extensions, tools. */
  piArgs?: string[];
  /**
   * The workflow's task prompt (gh-aw's prompt.txt). It frames the run but holds no user
   * instruction: Pi's first turn is this plus the first instruction from the relay.
   */
  taskPrompt: string;
  /** Unix Domain Socket of the host relay, the only way a run receives its instruction. */
  ipcSocketPath: string;
  /** The session directory; a session.json in it (restored before the run) is resumed. */
  sessionDir: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  idleExitMs?: number;
  interruptTimeoutMs?: number;
  completeAckTimeoutMs?: number;
  instructionTimeoutMs?: number;
  startTimeoutMs?: number;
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

/** Pi's first turn: the workflow's task prompt followed by the run's first instruction. */
export function composeFirstTurn(taskPrompt: string, instruction: string): string {
  const frame = taskPrompt.trimEnd();
  return frame ? `${frame}\n\n${instruction}` : instruction;
}

/**
 * The text Pi is sent for a user turn. Pi runs a prompt that starts with "/" as an extension
 * command (`/mcp login`, `/mcp reconnect`, …) before any extension can see it, so such a prompt
 * is sent with a leading space: the model reads the same words, and no command runs.
 */
export function asPiPrompt(text: string): string {
  return text.startsWith("/") ? ` ${text}` : text;
}

/** The text of a message's content, thinking left out. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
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

async function connectRelay(socketPath: string): Promise<net.Socket> {
  if (!fs.existsSync(socketPath)) {
    throw new Error(
      `No relay socket at ${socketPath}: a run receives its instruction only through the relay, so there is nothing to do. Start runs from the Worker.`,
    );
  }
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** The session the run resumes (restored before it), or a new one the bridge names. */
function sessionToOpen(sessionDir: string): { id: string; file?: string } {
  const id = readSessionId(sessionDir);
  if (!id) return { id: randomUUID() };
  const file = findSessionFile(sessionDir, id);
  if (!file) {
    // The restore step refuses an archive without it, so something else removed it.
    throw new Error(`session.json names session ${id}, but Pi's session file is missing`);
  }
  return { id, file };
}

/**
 * Runs inside the AWF sandbox (without OIDC credentials or the Gemini key).
 * Spawns Pi in RPC mode and bridges its JSONL records to the trusted host Relay over a scoped
 * Unix Domain Socket. Pi starts only once the run's first instruction arrives from the relay;
 * without one in time, the run fails. Only the commands built here reach Pi: what the relay sends
 * is read as text for a prompt, never passed through as an RPC command.
 */
export async function runPiBridge(options: PiBridgeOptions): Promise<number> {
  // Restored by the workflow's restore step, which fails the run if a checkpoint exists but cannot
  // be restored: without one here, this is the conversation's first session (or a fresh one).
  const session = sessionToOpen(options.sessionDir);
  const resumed = Boolean(session.file);

  const ipc = await connectRelay(options.ipcSocketPath);

  let child: ChildProcessWithoutNullStreams | null = null;
  /** The session Pi has confirmed it opened; until then nothing is sent to the model. */
  let activeSessionId: string | undefined = resumed ? session.id : undefined;
  let ready = false;
  let revision = 0;
  let accumulatedJsx = "";
  let sawDeltaForMessage = false;
  let turnInProgress = false;
  /** Whether Pi is running the agent loop (between agent_start and agent_settled). */
  let piStreaming = false;
  let closing = false;
  let stdinEnded = false;
  let commandSeq = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let interruptTimer: ReturnType<typeof setTimeout> | null = null;
  let startTimer: ReturnType<typeof setTimeout> | null = null;
  /** User turns taken from the relay whose user message Pi has not started yet, in order. */
  const pendingModelAckQueue: Array<{ messageId: string; expectedText: string }> = [];
  /**
   * Prompts not sent to Pi yet. The next goes only once Pi has started the one before (its user
   * message): two that reach Pi together can both pass its preflight before either starts the run,
   * and the second is then dropped without an error; and with at most one waiting inside Pi, an
   * abort that leaves it queued cannot let a later one overtake it. They also wait for Pi to
   * confirm the session.
   */
  const outgoing: Array<{ messageId: string; message: string }> = [];
  /** The prompt command awaiting Pi's response, and the relay message it carries. */
  let promptInFlight: { id: string; messageId: string } | null = null;
  let pendingInterrupt: { commandId: string; abortId: string } | null = null;
  /**
   * The `clear_queue` command taking back what Pi left queued when a run ended: an abort (the
   * browser's, or the guard's turn cap) ends Pi's run without its queued follow-ups. Nothing is
   * sent while it is out; then everything taken from the relay and not started goes again.
   */
  let recovering: string | null = null;

  /** The browser asked for the abort Pi settles with, so it is no error. */
  let abortRequested = false;
  let resolveCompleteAck: (() => void) | null = null;

  const sendToRelay = (msg: BridgeToRelayMessage): void => {
    if (!ipc.destroyed && ipc.writable) {
      ipc.write(`${JSON.stringify(msg)}\n`);
    }
  };

  const newSplitter = (reason: string) =>
    createUiJsxSplitter({
      onText(text) {
        sendToRelay({ type: "text.delta", text, revision });
      },
      onUiOpen(blockIndex) {
        revision = Math.max(revision + 1, blockIndex + 1);
        accumulatedJsx = "";
        sendToRelay({ type: "jsx.reset", revision, reason });
      },
      onUiDelta(text) {
        accumulatedJsx += text;
        sendToRelay({ type: "jsx.delta", text, revision });
      },
      onUiClose() {
        // UI block closed; final JSX accumulated in `accumulatedJsx`
      },
    });
  let splitter = newSplitter("ui_block_opened");
  let splitterUsed = false;
  let lastWritten = "";

  const writeText = (text: string) => {
    splitterUsed = true;
    lastWritten = text;
    splitter.write(text);
  };

  /** A user turn ended (or the next one began): a fence left open does not carry over. */
  const resetSplitter = () => {
    if (!splitterUsed) return;
    splitter.end();
    splitter = newSplitter("revision_update");
    splitterUsed = false;
    lastWritten = "";
  };

  const writeToPi = (command: Record<string, unknown>): void => {
    if (!child || stdinEnded || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(command)}\n`);
  };

  // Pi disposes its runtime the moment stdin ends, cutting a reply short, so stdin ends only
  // once Pi is idle; nothing may be written after.
  const endStdin = () => {
    if (stdinEnded || !child) return;
    stdinEnded = true;
    child.stdin.end();
  };

  const scheduleIdleExit = () => {
    if (idleTimer) clearTimeout(idleTimer);
    const ms = options.idleExitMs ?? DEFAULT_IDLE_EXIT_MS;
    if (closing || ms <= 0) {
      endStdin();
      return;
    }
    idleTimer = setTimeout(() => {
      if (!turnInProgress) endStdin();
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

  /** Taken from the relay and sent to Pi, but not started by it yet. */
  const sentNotStarted = () =>
    pendingModelAckQueue.some((p) => !outgoing.some((o) => o.messageId === p.messageId));

  const sendNextPrompt = (): void => {
    if (!ready || promptInFlight || recovering || sentNotStarted()) return;
    const next = outgoing.shift();
    if (!next) return;
    const id = `prompt-${++commandSeq}`;
    promptInFlight = { id, messageId: next.messageId };
    // Always queued as a follow-up: Pi rejects a prompt without one while it is streaming, and
    // ignores it when idle. A follow-up waits for the reply in progress, as the browser expects.
    writeToPi({ id, type: "prompt", message: next.message, streamingBehavior: "followUp" });
  };

  /** Nothing is running or waiting: the run can end once it has idled. */
  const settleIfIdle = () => {
    if (pendingModelAckQueue.length > 0 || promptInFlight || piStreaming || recovering) return;
    turnInProgress = false;
    if (ready) scheduleIdleExit();
  };

  /** Pi is idle but instructions it took have not started: take its queue back to send them again. */
  const recoverQueued = () => {
    if (recovering || promptInFlight || piStreaming || !ready || stdinEnded) return;
    if (!sentNotStarted()) return;
    recovering = `clear-${++commandSeq}`;
    writeToPi({ id: recovering, type: "clear_queue" });
  };

  const writeUserTurn = (messageId: string, text: string): void => {
    cancelIdleExit();
    turnInProgress = true;
    sendToRelay({ type: "input.ack", messageId, stage: "runner_accepted" });
    const message = asPiPrompt(text);
    pendingModelAckQueue.push({ messageId, expectedText: message });
    outgoing.push({ messageId, message });
    sendNextPrompt();
  };

  /** Stop Pi for good: the run fails with `code`, and nothing more is sent to it. */
  const failRun = (code: string, message: string) => {
    sendToRelay({ type: "error", code, message });
    endStdin();
    if (child && child.exitCode === null) signalProcessGroup(child, "SIGTERM");
  };

  const handleResponse = (ev: Record<string, unknown>): void => {
    const id = typeof ev.id === "string" ? ev.id : "";
    if (ev.command === "get_state" && id === "state") {
      if (startTimer) clearTimeout(startTimer);
      const data = (ev.data ?? {}) as { sessionId?: unknown };
      if (ev.success !== true || data.sessionId !== session.id) {
        // Never let the instruction reach a session other than the conversation's.
        failRun(
          "session_mismatch",
          `Pi opened session ${String(data.sessionId)} instead of ${session.id}`,
        );
        return;
      }
      if (!resumed) {
        try {
          writeSessionId(options.sessionDir, session.id);
        } catch (err) {
          failRun(
            "session_save_error",
            err instanceof Error ? err.message : "Failed to persist session.json",
          );
          return;
        }
      }
      activeSessionId = session.id;
      ready = true;
      sendNextPrompt();
      settleIfIdle();
      return;
    }
    if (ev.command === "prompt" && promptInFlight?.id === id) {
      const { messageId } = promptInFlight;
      promptInFlight = null;
      if (ev.success !== true) {
        const idx = pendingModelAckQueue.findIndex((item) => item.messageId === messageId);
        if (idx >= 0) pendingModelAckQueue.splice(idx, 1);
        sendToRelay({
          type: "error",
          code: "pi_input_rejected",
          message: `Pi did not take the instruction: ${typeof ev.error === "string" ? ev.error : "unknown error"}`,
        });
      }
      sendNextPrompt();
      settleIfIdle();
      return;
    }
    if (ev.command === "clear_queue" && id === recovering) {
      recovering = null;
      // Pi's queue is empty now: whatever it took and did not start goes again, in order, ahead of
      // instructions that arrived meanwhile.
      const again = pendingModelAckQueue
        .filter((p) => !outgoing.some((o) => o.messageId === p.messageId))
        .map((p) => ({ messageId: p.messageId, message: p.expectedText }));
      outgoing.unshift(...again);
      sendNextPrompt();
      settleIfIdle();
      return;
    }
    if (ev.command === "abort" && pendingInterrupt && id === pendingInterrupt.abortId) {
      clearInterruptTimer();
      // Idle when it arrived: no settle follows to clear it.
      if (!piStreaming) abortRequested = false;
      sendToRelay({
        type: "interrupt.ack",
        commandId: pendingInterrupt.commandId,
        stopped: ev.success === true,
        resumable: Boolean(activeSessionId),
        detail:
          ev.success === true
            ? "Active turn aborted; session remains resumable for follow-up input"
            : `Pi did not abort: ${typeof ev.error === "string" ? ev.error : "unknown error"}`,
      });
      pendingInterrupt = null;
      recoverQueued();
      settleIfIdle();
    }
  };

  const handlePiLine = (line: string): void => {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (ev.type) {
      case "response":
        handleResponse(ev);
        return;
      case "agent_start":
        piStreaming = true;
        return;
      case "message_start": {
        const message = ev.message as { role?: unknown; content?: unknown } | undefined;
        if (message?.role === "user") {
          // The model takes this user turn: the earlier one's reply is over.
          resetSplitter();
          // Only an instruction already sent can be the one Pi starts.
          const sent = (item: { messageId: string }) =>
            !outgoing.some((o) => o.messageId === item.messageId);
          const text = textOf(message.content);
          let idx = pendingModelAckQueue.findIndex(
            (item) => sent(item) && item.expectedText === text,
          );
          if (idx < 0) idx = pendingModelAckQueue.findIndex(sent);
          const [acked] = idx >= 0 ? pendingModelAckQueue.splice(idx, 1) : [];
          if (acked) {
            sendToRelay({ type: "input.ack", messageId: acked.messageId, stage: "model_accepted" });
          }
          sendNextPrompt();
        } else if (message?.role === "assistant") {
          sawDeltaForMessage = false;
          // After a tool call the reply goes on in a new message: a fence it opens with starts a
          // line of its own, not the end of the text before the call.
          if (splitterUsed && !lastWritten.endsWith("\n")) writeText("\n");
        }
        return;
      }
      case "message_update": {
        const update = ev.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
        // Only text: thinking and tool-call arguments never leave the sandbox.
        if (
          update?.type === "text_delta" &&
          typeof update.delta === "string" &&
          update.delta.length > 0
        ) {
          sawDeltaForMessage = true;
          writeText(update.delta);
        }
        return;
      }
      case "message_end": {
        const message = ev.message as
          | { role?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown }
          | undefined;
        if (message?.role !== "assistant") return;
        // A provider that does not stream still ends with the whole message.
        if (!sawDeltaForMessage) {
          const text = textOf(message.content);
          if (text) writeText(text);
        }
        sawDeltaForMessage = false;
        if (message.stopReason === "error") {
          sendToRelay({
            type: "error",
            code: "pi_turn_error",
            message:
              typeof message.errorMessage === "string" && message.errorMessage
                ? message.errorMessage
                : "The model call failed",
          });
        }
        return;
      }
      case "auto_retry_end":
        if (ev.success === false) {
          sendToRelay({
            type: "error",
            code: "pi_retry_exhausted",
            message: typeof ev.finalError === "string" ? ev.finalError : "Retries exhausted",
          });
        }
        return;
      case "extension_error":
        sendToRelay({
          type: "error",
          code: "pi_extension_error",
          message: `A Pi extension failed in ${String(ev.event)}: ${String(ev.error)}`,
        });
        return;
      case "agent_settled":
        piStreaming = false;
        resetSplitter();
        // Stopped by something other than the browser: the guard's turn limit, or Pi itself.
        if (ev.aborted === true && !pendingInterrupt && !abortRequested) {
          sendToRelay({
            type: "error",
            code: "pi_reply_aborted",
            message:
              "Pi stopped the reply before it finished (the workflow's turn limit, or an error)",
          });
        }
        abortRequested = false;
        recoverQueued();
        settleIfIdle();
        return;
    }
  };

  /** Start Pi (it becomes `child`); `exited` resolves with its exit code. */
  const startPi = (): { exited: Promise<number> } => {
    const sessionsDir = path.join(options.sessionDir, PI_SESSIONS_DIR);
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    const args: string[] = [
      ...(options.piBaseArgs ?? []),
      "--mode",
      "rpc",
      "--session-dir",
      sessionsDir,
      // By file: an id is looked up only among sessions of the current directory, and a miss
      // silently starts a new session under that id.
      ...(session.file ? ["--session", session.file] : ["--session-id", session.id]),
      ...(options.piArgs ?? []),
      "--append-system-prompt",
      formatSlideDeckPrompt(),
    ];

    // Strip credentials defensively from the child env even if run outside AWF
    const childEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    for (const name of [
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "GITHUB_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
    ]) {
      delete childEnv[name];
    }

    // Its own process group, so a stop reaches what it started too
    const pi: ChildProcessWithoutNullStreams = spawn(options.piCommand, args, {
      cwd: options.cwd ?? process.cwd(),
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    pi.stdin.on("error", () => {
      // Pi exiting closes its stdin; the exit itself is reported below.
    });
    child = pi;

    readJsonLines(pi.stdout, handlePiLine);
    // Never forward raw stderr to browsers: it stays in the runner's step log
    pi.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));

    startTimer = setTimeout(() => {
      failRun(
        "pi_start_timeout",
        `Pi did not open its session within ${options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS} ms`,
      );
    }, options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);

    const exited = new Promise<number>((resolve) => {
      pi.once("error", (err) => {
        sendToRelay({ type: "error", code: "pi_spawn_error", message: err.message });
        resolve(1);
      });
      pi.once("close", (code, signal) => {
        cancelIdleExit();
        clearInterruptTimer();
        if (startTimer) clearTimeout(startTimer);
        splitter.end();
        if (pendingInterrupt) {
          sendToRelay({
            type: "interrupt.ack",
            commandId: pendingInterrupt.commandId,
            stopped: true,
            resumable: Boolean(activeSessionId),
            detail: signal ? `Pi stopped by ${signal}` : `Pi exited with code ${code ?? 0}`,
          });
          pendingInterrupt = null;
        }
        if (!stdinEnded) {
          sendToRelay({
            type: "error",
            code: "pi_exited",
            message: signal ? `Pi stopped by ${signal}` : `Pi exited with code ${code ?? 0}`,
          });
        }
        resolve(code ?? (signal ? 130 : 0));
      });
    });

    // Pi names the session it opened; the instruction waits for that.
    writeToPi({ id: "state", type: "get_state" });
    return { exited };
  };

  // Settles once: with Pi's exit once it has started, or with why it never did.
  let resolveRun!: (exited: Promise<number>) => void;
  let rejectRun!: (err: Error) => void;
  const run = new Promise<number>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });
  let failedBeforeStart = false;
  const instructionTimeoutMs = options.instructionTimeoutMs ?? DEFAULT_INSTRUCTION_TIMEOUT_MS;
  const failBeforeStart = (code: string, message: string): void => {
    if (child || failedBeforeStart) return;
    failedBeforeStart = true;
    clearTimeout(instructionTimer);
    sendToRelay({ type: "error", code, message });
    rejectRun(new Error(message));
  };
  const instructionTimer = setTimeout(() => {
    failBeforeStart(
      "instruction_timeout",
      `No instruction arrived through the relay within ${instructionTimeoutMs} ms, so Pi was not started. A run gets its instruction from the Worker after it starts; a run started by hand has none.`,
    );
  }, instructionTimeoutMs);
  ipc.once("close", () => {
    failBeforeStart(
      "relay_disconnected",
      "The relay disconnected before the run's instruction arrived, so Pi was not started.",
    );
  });

  // Handle inbound commands from host Relay over the Unix socket
  readJsonLines(ipc, (line) => {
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
      if (failedBeforeStart) return;
      if (typeof msg.text !== "string" || typeof msg.messageId !== "string") return;
      const formatted = formatPromptWithContext(msg.text, msg.viewContext);
      if (!child) {
        // The run's instruction: only now does Pi start, with it as its first turn.
        clearTimeout(instructionTimer);
        resolveRun(startPi().exited);
        writeUserTurn(msg.messageId, composeFirstTurn(options.taskPrompt, formatted));
        return;
      }
      if (closing || stdinEnded) {
        sendToRelay({
          type: "error",
          code: "run_closing",
          message: "This run is ending and did not take the instruction; send it again to continue",
        });
        return;
      }
      writeUserTurn(msg.messageId, formatted);
    } else if (msg.type === "interrupt") {
      if (!child) {
        sendToRelay({
          type: "interrupt.ack",
          commandId: msg.commandId,
          stopped: false,
          resumable: false,
          detail: "Pi has not started: the run's instruction has not arrived yet",
        });
        return;
      }
      if (child.exitCode !== null || child.killed || stdinEnded) {
        sendToRelay({
          type: "interrupt.ack",
          commandId: msg.commandId,
          stopped: true,
          resumable: false,
          detail: "Pi already exited",
        });
        return;
      }
      if (!ready) {
        // Nothing is running yet to stop, and dropping the instruction would lose what comes with
        // it (the task prompt, a deck the Worker attached): it runs once Pi is up.
        sendToRelay({
          type: "interrupt.ack",
          commandId: msg.commandId,
          stopped: false,
          resumable: true,
          detail:
            "Pi is still starting; the instruction runs once it is up, so interrupt again then",
        });
        return;
      }
      const abortId = `abort-${++commandSeq}`;
      pendingInterrupt = { commandId: msg.commandId, abortId };
      abortRequested = true;
      clearInterruptTimer();
      // Pi's queued follow-ups survive the abort through recoverQueued once it has settled.
      writeToPi({ id: abortId, type: "abort" });
      const timeoutMs = options.interruptTimeoutMs ?? 5000;
      interruptTimer = setTimeout(() => {
        if (pendingInterrupt?.abortId === abortId) {
          sendToRelay({
            type: "interrupt.ack",
            commandId: msg.commandId,
            stopped: false,
            resumable: Boolean(activeSessionId),
            detail: "Interrupt timed out waiting for Pi to stop; use workflow cancel if stuck",
          });
          pendingInterrupt = null;
        }
      }, timeoutMs);
    } else if (msg.type === "shutdown") {
      if (!child) {
        failBeforeStart(
          "run_closed",
          "The run was ended before its instruction arrived, so Pi was not started.",
        );
        return;
      }
      // Pi finishes the reply in progress (and anything already queued), then exits.
      closing = true;
      cancelIdleExit();
      if (!turnInProgress) endStdin();
    }
  });

  const closeIpc = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      if (ipc.destroyed) resolve();
      else ipc.end(() => resolve());
    });
  };

  // The DO answers the hello with the run's instruction (and any follow-ups queued meanwhile).
  sendToRelay({ type: "hello", sessionId: activeSessionId, resumed });

  let exitCode: number;
  try {
    exitCode = await run;
  } catch (err) {
    await closeIpc();
    throw err;
  }

  if (!ipc.destroyed) {
    const ackWait = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolveCompleteAck = null;
        resolve();
      }, options.completeAckTimeoutMs ?? DEFAULT_COMPLETE_ACK_TIMEOUT_MS);
      resolveCompleteAck = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    sendToRelay({
      type: "complete",
      exitCode,
      sessionId: activeSessionId,
      finalJsx: accumulatedJsx,
    });

    await ackWait;
  }
  await closeIpc();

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
