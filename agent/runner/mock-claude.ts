#!/usr/bin/env node
/**
 * Realistic local Claude Code CLI simulator for end-to-end PoC verification.
 *
 * Implements the verified Claude Code CLI flags:
 *   --print --input-format stream-json --output-format stream-json
 *   --include-partial-messages --replay-user-messages --verbose [--resume <uuid>]
 *
 * Persists session transcripts under CLAUDE_CONFIG_DIR/projects/<sessionId>.jsonl
 * so cross-run session continuation is verified end-to-end.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
let resumeId: string | null = null;
const resumeIdx = args.indexOf("--resume");
if (resumeIdx >= 0 && args[resumeIdx + 1]) {
  resumeId = args[resumeIdx + 1]!;
}

const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.cwd(), ".mock-claude");
const projectsDir = path.join(configDir, "projects");
fs.mkdirSync(projectsDir, { recursive: true });

const sessionId = resumeId ?? randomUUID();
const transcriptPath = path.join(projectsDir, `${sessionId}.jsonl`);

const history: Array<{ role: string; content: string }> = [];
if (resumeId && fs.existsSync(transcriptPath)) {
  const lines = fs.readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean);
  for (const l of lines) {
    try {
      history.push(JSON.parse(l) as { role: string; content: string });
    } catch {
      // ignore
    }
  }
}

function emit(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

emit({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  resumed: Boolean(resumeId),
  history_length: history.length,
});

let interrupted = false;
let turnCount = 0;

process.on("SIGINT", () => {
  interrupted = true;
});

async function streamTextChunks(text: string): Promise<boolean> {
  const chunkSize = 18;
  for (let i = 0; i < text.length; i += chunkSize) {
    if (interrupted) return false;
    const delta = text.slice(i, i + chunkSize);
    emit({
      type: "stream_event",
      session_id: sessionId,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: delta },
      },
    });
    await new Promise((r) => setTimeout(r, 8));
  }
  return true;
}

function buildResponse(prompt: string, turn: number): string {
  const resumedNote =
    history.length > 0
      ? `前回の会話（${history.length}件の履歴）を引き継ぎました。`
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
    `    <Callout tone="accent">履歴件数: ${history.length + 1}</Callout>`,
    `  </Slide>`,
    `</Deck>`,
    "```",
    "",
    "スライドの生成が完了しました。",
  ].join("\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const queue: string[] = [];
let processing = false;
let stdinClosed = false;

async function drainQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  while (queue.length > 0) {
    const rawLine = queue.shift()!;
    let parsed: { type?: string; message?: { role?: string; content?: string } };
    try {
      parsed = JSON.parse(rawLine) as typeof parsed;
    } catch {
      continue;
    }
    const prompt = parsed.message?.content ?? "";
    // Echo user message (--replay-user-messages)
    emit({
      type: "user",
      session_id: sessionId,
      message: { role: "user", content: prompt },
    });

    turnCount += 1;
    interrupted = false;
    const responseText = buildResponse(prompt, turnCount);
    const completed = await streamTextChunks(responseText);

    if (!completed) {
      emit({
        type: "result",
        subtype: "interrupted",
        session_id: sessionId,
        is_error: false,
      });
      continue;
    }

    history.push({ role: "user", content: prompt });
    history.push({ role: "assistant", content: responseText });
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ role: "user", content: prompt })}\n${JSON.stringify({ role: "assistant", content: responseText })}\n`,
    );

    // Also emit finalized assistant message (must NOT be duplicated by bridge!)
    emit({
      type: "assistant",
      session_id: sessionId,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "INTERNAL_THINKING_MUST_NOT_LEAK" },
          { type: "text", text: responseText },
        ],
      },
    });
    emit({
      type: "result",
      subtype: "success",
      session_id: sessionId,
      is_error: false,
    });
  }
  processing = false;
  if (stdinClosed) {
    process.exit(0);
  }
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  queue.push(line);
  void drainQueue();
});

rl.on("close", () => {
  stdinClosed = true;
  if (!processing && queue.length === 0) {
    process.exit(0);
  }
});
