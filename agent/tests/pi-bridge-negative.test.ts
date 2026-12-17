import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { asPiPrompt, runPiBridge, type BridgeToRelayMessage } from "../runner/pi-bridge";
import { readJsonLines } from "../runner/jsonl";
import { writeSessionId } from "../runner/session-checkpoint";

/** The bridge against the mock Pi, driven by a relay that sends whatever a test gives it. */
const MOCK_PI = path.resolve(import.meta.dirname, "../runner/mock-pi.ts");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function run(
  lines: (send: (line: string) => void, received: BridgeToRelayMessage[]) => Promise<void>,
  opts: { env?: NodeJS.ProcessEnv; sessionDir?: (tmp: string) => string } = {},
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-neg-"));
  dirs.push(tmp);
  const socketPath = path.join(tmp, "relay.sock");
  const commandLog = path.join(tmp, "commands.log");
  const received: BridgeToRelayMessage[] = [];
  let peer = null as net.Socket | null;
  const server = net.createServer((socket) => {
    peer = socket;
    readJsonLines(socket, (line) => received.push(JSON.parse(line) as BridgeToRelayMessage));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const until = async (match: (m: BridgeToRelayMessage) => boolean) => {
    while (!received.some(match)) await new Promise((r) => setTimeout(r, 10));
  };
  try {
    const bridge = runPiBridge({
      piCommand: process.execPath,
      piBaseArgs: ["--experimental-strip-types", MOCK_PI],
      taskPrompt: "Task",
      ipcSocketPath: socketPath,
      sessionDir: opts.sessionDir?.(tmp) ?? path.join(tmp, "pi-session"),
      env: { ...process.env, MOCK_PI_COMMAND_LOG: commandLog, ...opts.env },
      idleExitMs: 0,
    });
    await until((m) => m.type === "hello");
    await lines((line) => peer?.write(`${line}\n`), received);
    await until((m) => m.type === "complete");
    peer!.write(`${JSON.stringify({ type: "complete.ack" })}\n`);
    const exitCode = await bridge;
    const log = fs.existsSync(commandLog) ? fs.readFileSync(commandLog, "utf8").split("\n") : [];
    return { exitCode, received, env: log[0] ?? "", commands: log.slice(1).filter(Boolean) };
  } finally {
    peer?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Pi bridge: only its own commands reach Pi", () => {
  it("never passes a relay message through as an RPC command", async () => {
    const result = await run(async (send, received) => {
      // Shapes a compromised relay path could try: Pi's shell, a session switch, raw commands
      send(JSON.stringify({ type: "bash", command: "id" }));
      send(JSON.stringify({ type: "switch_session", sessionPath: "/tmp/x.jsonl" }));
      send(JSON.stringify({ type: "prompt", message: "smuggled" }));
      send("not json at all");
      send(JSON.stringify({ type: "input", messageId: "m-1", text: "real", type2: "bash" }));
      while (!received.some((m) => m.type === "input.ack" && m.stage === "model_accepted")) {
        await new Promise((r) => setTimeout(r, 10));
      }
      send(JSON.stringify({ type: "input", messageId: 7, text: "bad id" }));
      send(JSON.stringify({ type: "input", messageId: "m-2", text: { nested: true } }));
    });
    expect(result.exitCode).toBe(0);
    expect(new Set(result.commands)).toEqual(new Set(["get_state", "prompt"]));
    expect(result.commands.filter((c) => c === "prompt")).toHaveLength(1);
  });

  it("keeps the model keys, OIDC and GitHub tokens out of Pi's environment", async () => {
    const result = await run(
      async (send) => send(JSON.stringify({ type: "input", messageId: "m-1", text: "go" })),
      {
        env: {
          ANTHROPIC_API_KEY: "a",
          GEMINI_API_KEY: "k",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
          GITHUB_TOKEN: "g",
        },
      },
    );
    expect(result.env).toBe("env ");
  });

  it("stops before the instruction reaches a session other than the conversation's", async () => {
    const sessionId = "6f1c1e9e-3d0a-4b8e-9a77-0c1d2e3f4a5b";
    const result = await run(
      async (send) => send(JSON.stringify({ type: "input", messageId: "m-1", text: "go" })),
      {
        sessionDir: (tmp) => {
          const dir = path.join(tmp, "pi-session");
          writeSessionId(dir, sessionId);
          fs.mkdirSync(path.join(dir, "sessions"));
          // A file under the conversation's name whose header names another session
          fs.writeFileSync(
            path.join(dir, "sessions", `t_${sessionId}.jsonl`),
            `${JSON.stringify({ type: "session", version: 3, id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" })}\n`,
          );
          return dir;
        },
      },
    );
    expect(result.commands).toEqual(["get_state"]);
    expect(result.received).toContainEqual({
      type: "error",
      code: "session_mismatch",
      message: `Pi opened session 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d instead of ${sessionId}`,
    });
    // The run fails; it names the restored session, which the relay does not save again
    expect(result.exitCode).not.toBe(0);
    expect(
      result.received.some((m) => m.type === "input.ack" && m.stage === "model_accepted"),
    ).toBe(false);
  });

  it("reports Pi exiting on its own, and the run fails", async () => {
    const result = await run(
      async (send) => send(JSON.stringify({ type: "input", messageId: "m-1", text: "go" })),
      { env: { MOCK_PI_EXIT_CODE: "3" } },
    );
    expect(result.exitCode).toBe(3);
    expect(result.received).toContainEqual({
      type: "error",
      code: "pi_exited",
      message: "Pi exited with code 3",
    });
    expect(result.received.at(-1)).toMatchObject({ type: "complete", exitCode: 3 });
  });

  it("tells the browser when Pi stops a reply nobody interrupted", async () => {
    const result = await run(
      async (send) => send(JSON.stringify({ type: "input", messageId: "m-1", text: "go" })),
      { env: { MOCK_PI_SETTLE_ABORTED: "1" } },
    );
    expect(result.received).toContainEqual({
      type: "error",
      code: "pi_reply_aborted",
      message: "Pi stopped the reply before it finished (the workflow's turn limit, or an error)",
    });
  });

  it("keeps every instruction when an interrupt comes while Pi is still starting", async () => {
    let sessionDir = "";
    const result = await run(
      async (send, received) => {
        send(JSON.stringify({ type: "input", messageId: "m-1", text: "first" }));
        send(JSON.stringify({ type: "input", messageId: "m-2", text: "second" }));
        send(JSON.stringify({ type: "interrupt", commandId: "c-1" }));
        while (
          !received.some(
            (m) => m.type === "input.ack" && m.messageId === "m-2" && m.stage === "model_accepted",
          )
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
      },
      {
        env: { MOCK_PI_STATE_DELAY_MS: "300" },
        sessionDir: (tmp) => (sessionDir = path.join(tmp, "pi-session")),
      },
    );
    // Nothing was running to stop; the instructions (with the task prompt in front) all run
    expect(result.received).toContainEqual({
      type: "interrupt.ack",
      commandId: "c-1",
      stopped: false,
      resumable: true,
      detail: "Pi is still starting; the instruction runs once it is up, so interrupt again then",
    });
    expect(result.exitCode).toBe(0);
    const sessions = path.join(sessionDir, "sessions");
    const users = fs
      .readFileSync(path.join(sessions, fs.readdirSync(sessions)[0]!), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; message?: { role: string; content: string } })
      .filter((e) => e.message?.role === "user")
      .map((e) => e.message!.content);
    expect(users).toEqual(["Task\n\nfirst", "second"]);
  });

  it("keeps a reply holding U+2028 in one piece across the relay socket", async () => {
    const result = await run(async (send) =>
      send(JSON.stringify({ type: "input", messageId: "m-1", text: "line separator" })),
    );
    const text = result.received
      .filter(
        (m): m is Extract<BridgeToRelayMessage, { type: "text.delta" }> => m.type === "text.delta",
      )
      .map((m) => m.text)
      .join("");
    expect(text).toContain("line separator");
  });

  it("sends a prompt starting with / with a leading space, and nothing else changed", () => {
    expect(asPiPrompt("/mcp login github")).toBe(" /mcp login github");
    expect(asPiPrompt("/skill:x")).toBe(" /skill:x");
    expect(asPiPrompt("make a deck / with slashes")).toBe("make a deck / with slashes");
    expect(asPiPrompt(" /already spaced")).toBe(" /already spaced");
  });
});
