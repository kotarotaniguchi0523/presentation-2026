#!/usr/bin/env node
/**
 * A local stand-in for `pi --mode rpc` (Pi 1.6.1) for end-to-end tests of the bridge.
 *
 * Speaks the RPC records the bridge relies on: `prompt` (with `streamingBehavior`), `abort`,
 * `get_state`; `message_start`/`message_update`/`message_end`, `agent_start`/`agent_settled`
 * events; and opens sessions as Pi does: `--session-id <id>` creates `<dir>/<ts>_<id>.jsonl` once
 * the first reply is in, `--session <file>` resumes that file. Like Pi, it disposes at once when
 * stdin ends, cutting a reply short, and runs a prompt starting with "/" as an extension command.
 *
 * MOCK_PI_COMMAND_LOG names a file each received command type is appended to, after a line
 * naming which credentials were in its environment. MOCK_PI_EXIT_CODE makes it exit at once;
 * MOCK_PI_SETTLE_ABORTED makes every reply settle as aborted (as a turn cap or extension would);
 * MOCK_PI_STATE_DELAY_MS holds back the answer to `get_state`, as a slow start would.
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const sessionDir = option("--session-dir") ?? path.join(process.cwd(), ".mock-pi");
const resumeFile = option("--session");
const commandLog = process.env.MOCK_PI_COMMAND_LOG;

interface Entry {
  type: string;
  id?: string;
  message?: { role: string; content: unknown };
}

let sessionId: string;
let sessionFile: string;
let history: Entry[] = [];
if (resumeFile) {
  const lines = fs.readFileSync(resumeFile, "utf8").split("\n").filter(Boolean);
  const header = JSON.parse(lines[0]!) as Entry;
  sessionId = header.id!;
  sessionFile = resumeFile;
  history = lines.slice(1).map((l) => JSON.parse(l) as Entry);
} else {
  sessionId = option("--session-id") ?? crypto.randomUUID();
  const stamp = new Date().toISOString().replaceAll(":", "-").replace(".", "-");
  sessionFile = path.join(sessionDir, `${stamp}_${sessionId}.jsonl`);
}
const priorMessages = history.filter((e) => e.type === "message").length;
if (commandLog) {
  const secrets = [
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "GITHUB_TOKEN",
  ];
  fs.appendFileSync(commandLog, `env ${secrets.filter((name) => process.env[name]).join(",")}\n`);
}
if (process.env.MOCK_PI_EXIT_CODE) process.exit(Number(process.env.MOCK_PI_EXIT_CODE));

function emit(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function persist(entries: Entry[]): void {
  if (!fs.existsSync(sessionFile)) {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: process.cwd() })}\n`,
    );
  }
  for (const entry of entries) fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
  history.push(...entries);
}

function buildResponse(prompt: string, turn: number): string {
  const resumedNote =
    priorMessages > 0
      ? `前回の会話（${priorMessages}件の履歴）を引き継ぎました。`
      : "新しいセッションを開始しました。";
  const escapedPrompt = prompt.replaceAll("<", "&lt;").replaceAll(">", "&gt;").slice(0, 120);
  return [
    `${resumedNote} リクエスト「${escapedPrompt}」に沿ってスライドを生成します。`,
    "",
    "```ui+jsx",
    `<Deck title="Generated Deck #${turn}" theme="olivia">`,
    `  <Slide layout="cover" path="cover">`,
    `    <Heading level={1}>GitHub-native Generative Agent</Heading>`,
    `    <Lead>Turn ${turn}: ${escapedPrompt}</Lead>`,
    `  </Slide>`,
    `  <Slide path="architecture">`,
    `    <Heading>リアルタイム構成</Heading>`,
    `    <List>`,
    `      <Item>GitHub Actions + gh-aw で実行と権限を分離</Item>`,
    `      <Item>Cloudflare Durable Objects で双方向調停</Item>`,
    `      <Item>ingenui と suraido.js で単一 Deck を逐次描画</Item>`,
    `    </List>`,
    `    <Callout tone="accent">履歴件数: ${priorMessages + 1}</Callout>`,
    `  </Slide>`,
    `</Deck>`,
    "```",
    "",
    "スライドの生成が完了しました。",
  ].join("\n");
}

let streaming = false;
let aborted = false;
let turnCount = 0;
const followUps: string[] = [];
/** Abort commands answered once the run has settled, as Pi answers them. */
const abortsAwaitingIdle: Array<() => void> = [];

async function runAgent(first: string): Promise<void> {
  streaming = true;
  aborted = false;
  emit({ type: "agent_start" });
  let next: string | undefined = first;
  while (next !== undefined) {
    const prompt: string = next;
    emit({ type: "turn_start" });
    const user = { role: "user", content: prompt, timestamp: Date.now() };
    emit({ type: "message_start", message: user });
    emit({ type: "message_end", message: user });
    turnCount += 1;
    const text = buildResponse(prompt, turnCount);
    emit({ type: "message_start", message: { role: "assistant", content: [] } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "INTERNAL_THINKING_MUST_NOT_LEAK" },
    });
    let sent = 0;
    while (sent < text.length && !aborted) {
      emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 1,
          delta: text.slice(sent, sent + 18),
        },
      });
      sent += 18;
      await new Promise((r) => setTimeout(r, 8));
    }
    const assistant = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "INTERNAL_THINKING_MUST_NOT_LEAK" },
        { type: "text", text: text.slice(0, sent) },
      ],
      stopReason: aborted ? "aborted" : "stop",
    };
    emit({ type: "message_end", message: assistant });
    emit({ type: "turn_end", message: assistant, toolResults: [] });
    persist([
      { type: "message", message: { role: "user", content: prompt } },
      { type: "message", message: { role: "assistant", content: assistant.content } },
    ]);
    // An abort ends the run, as in Pi: queued follow-ups stay queued and do not run.
    if (aborted) break;
    next = followUps.shift();
  }
  emit({ type: "agent_end", messages: [], willRetry: false });
  streaming = false;
  emit({
    type: "agent_settled",
    aborted: aborted || process.env.MOCK_PI_SETTLE_ABORTED === "1",
  });
  aborted = false;
  for (const answer of abortsAwaitingIdle.splice(0)) answer();
}

function handle(command: {
  id?: string;
  type?: string;
  message?: string;
  streamingBehavior?: string;
}) {
  if (commandLog) fs.appendFileSync(commandLog, `${command.type}\n`);
  const respond = (data?: unknown) =>
    emit({ id: command.id, type: "response", command: command.type, success: true, data });
  switch (command.type) {
    case "get_state": {
      const answer = () =>
        respond({ sessionId, sessionFile, isStreaming: streaming, messageCount: history.length });
      const delay = Number(process.env.MOCK_PI_STATE_DELAY_MS ?? 0);
      if (delay > 0) setTimeout(answer, delay);
      else answer();
      return;
    }
    case "prompt": {
      const message = command.message ?? "";
      if (message.startsWith("/")) {
        respond({ disposition: "handled" });
        return;
      }
      if (streaming) {
        if (!command.streamingBehavior) {
          emit({
            id: command.id,
            type: "response",
            command: "prompt",
            success: false,
            error: "Agent is already processing. Specify streamingBehavior",
          });
          return;
        }
        followUps.push(message);
        respond({ disposition: "queued" });
        return;
      }
      respond({ disposition: "started" });
      void runAgent(message);
      return;
    }
    case "abort":
      if (!streaming) {
        respond();
        return;
      }
      aborted = true;
      abortsAwaitingIdle.push(() => respond());
      return;
    case "clear_queue":
      respond({ steering: [], followUp: followUps.splice(0) });
      return;
    default:
      emit({
        id: command.id,
        type: "response",
        command: command.type,
        success: false,
        error: `Unknown command: ${command.type}`,
      });
  }
}

let buffered = "";
process.stdin.on("data", (chunk: Buffer) => {
  buffered += chunk.toString("utf8");
  let newline = buffered.indexOf("\n");
  while (newline >= 0) {
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line) as Parameters<typeof handle>[0]);
    newline = buffered.indexOf("\n");
  }
});
// Pi disposes its runtime when stdin ends, whatever is in progress.
process.stdin.on("end", () => process.exit(0));
