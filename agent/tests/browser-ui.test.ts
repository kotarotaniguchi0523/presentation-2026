import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { RPCHandler } from "@orpc/server/fetch";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vite-plus/test";
import * as v from "valibot";
import { WebSocketServer } from "ws";
import { ClientCommandSchema, RPC_PREFIX } from "../src/protocol";
import { appRouter, type OrpcContext, type WorkerEnv } from "../src/worker/orpc";

const CHROME_PATH = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const DIST_CLIENT = path.resolve(
  import.meta.dirname,
  "../.cloudflare/output/v1/workers/default/assets",
);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

const BASE_STATE = {
  conversationId: "999:1",
  repositoryId: "999",
  issueNumber: 1,
  issueUrl: "https://github.com/owner/central/issues/1",
  title: "Live Streaming Deck",
  targetRepos: ["owner/repo-a"],
  activeRun: { repositoryId: "999", runId: 101, attempt: 1 },
  lastCheckpoint: null,
  pendingCheckpoint: null,
  lastDeckRun: null,
  status: "running" as const,
  runnerConnection: "online" as const,
  revision: 1,
  lastSeq: 0,
  persistence: {
    sessionSaved: "unknown" as const,
    artifactSaved: "unknown" as const,
    artifactUrl: null,
    artifactId: null,
    artifactChecksum: null,
    sourceArtifactUrl: null,
  },
  updatedAt: "2026-11-28T00:00:00Z",
};

/** The deck the test socket streams in three chunks (also what getSnapshot reports). */
const STREAMED_CHUNKS = [
  '<Deck title="Chrome E2E"><Slide><Heading>Live Chrome ',
  "Slide</Heading><Paragraph>Streamed over MessageChannel.</Paragraph></Slide>",
  "<Slide><Heading>Slide Two</Heading></Slide></Deck>",
];

/**
 * `state` overrides the conversation's state; `stub` adds DO methods beyond getSnapshot;
 * `quickEditReply` is what Workers AI streams back to a quick edit.
 */
function startFullStackTestServer(
  options: {
    state?: Record<string, unknown>;
    stub?: Record<string, unknown>;
    quickEditReply?: string;
  } = {},
) {
  const rpcHandler = new RPCHandler(appRouter);

  const mockState = { ...BASE_STATE, ...options.state };

  const mockEnv: WorkerEnv = {
    CONVERSATION_SESSION: {
      idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
      get: () => ({
        ...options.stub,
        getSnapshot: async () => ({
          state: mockState,
          jsx: STREAMED_CHUNKS.join(""),
          jsxFinalized: false,
          chatMessages: [
            {
              id: "u1",
              role: "user",
              text: "Create a 2-slide architecture deck",
              ackStage: "model_accepted",
              createdAt: "2026-11-28T00:00:00Z",
            },
          ],
        }),
      }),
    } as unknown as WorkerEnv["CONVERSATION_SESSION"],
    AI: {
      async run(_model: string, inputs: { stream?: boolean }) {
        if (inputs.stream) {
          return new Response(
            `data: ${JSON.stringify({ response: options.quickEditReply ?? "" })}\n\ndata: [DONE]\n\n`,
          ).body;
        }
        return {
          response: JSON.stringify(["2枚目に比較表を追加して", "全体の文字量を減らして"]),
        };
      },
    } as unknown as Ai,
    GITHUB_TOKEN: "test",
    GITHUB_CENTRAL_REPO_ID: "999",
    GITHUB_CENTRAL_OWNER: "owner",
    GITHUB_CENTRAL_REPO: "central",
    GITHUB_WORKFLOW_FILE: "agent.lock.yml",
    GITHUB_WORKFLOW_REF: "main",
    ALLOWED_TARGET_REPOS: "owner/repo-a,owner/repo-b",
    OIDC_AUDIENCE: "https://agent.example/runner",
    CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
    CF_ACCESS_AUD: "aud",
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname.startsWith(`${RPC_PREFIX}/`)) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(url.toString(), {
        method: req.method ?? "GET",
        headers: req.headers as Record<string, string>,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });

      const ctx: OrpcContext = {
        env: mockEnv,
        user: { email: "test@example.com", sub: "u-1", exp: 9_999_999_999 },
        requestUrl: url.toString(),
        getGitHub: () => ({
          async listConversationIssues() {
            return [
              {
                issueNumber: 1,
                title: "Live Streaming Deck",
                htmlUrl: "https://github.com/owner/central/issues/1",
                state: "open",
                updatedAt: "2026-11-28T00:00:00Z",
              },
            ];
          },
          async createConversationIssue(p) {
            return {
              issueNumber: 2,
              title: p.title,
              htmlUrl: "https://github.com/owner/central/issues/2",
              state: "open",
              updatedAt: "2026-11-28T00:00:00Z",
            };
          },
          async dispatchWorkflow() {
            return { repositoryId: "999", runId: 102, attempt: 1 };
          },
          async getWorkflowRun(runId) {
            return { runId, attempt: 1, status: "in_progress", conclusion: null, htmlUrl: "" };
          },
          async cancelWorkflowRun() {},
          async saveIssueArtifact() {
            return { supported: true, artifactId: "a1", htmlUrl: null, fallbackRequired: false };
          },
          async listRunArtifacts() {
            return [];
          },
        }),
      };

      const { matched, response } = await rpcHandler.handle(webReq, {
        prefix: RPC_PREFIX,
        context: ctx,
      });
      if (matched) {
        const buf = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(buf);
        return;
      }
    }

    const isAsset = url.pathname.startsWith("/assets/");
    const isPreview = url.pathname === "/preview.html";
    const rel =
      isAsset || isPreview || url.pathname.includes(".")
        ? url.pathname.replace(/^\/+/, "")
        : "index.html";
    const filePath = path.resolve(DIST_CLIENT, rel);
    if (!filePath.startsWith(DIST_CLIENT) || !fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath);
    const headers: Record<string, string> = {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
    };
    if (isAsset || isPreview) {
      headers["Access-Control-Allow-Origin"] = "*";
      headers["Cross-Origin-Resource-Policy"] = "cross-origin";
      if (isPreview) {
        headers["Cross-Origin-Embedder-Policy"] = "credentialless";
      }
    } else {
      headers["Cross-Origin-Opener-Policy"] = "same-origin";
      headers["Cross-Origin-Embedder-Policy"] = "require-corp";
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });

  const wss = new WebSocketServer({ server });
  const received: Array<v.InferOutput<typeof ClientCommandSchema>> = [];
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const text = new TextDecoder().decode(Array.isArray(raw) ? Buffer.concat(raw) : raw);
      received.push(v.parse(ClientCommandSchema, JSON.parse(text)));
    });
    ws.send(
      JSON.stringify({
        type: "snapshot",
        fullReload: true,
        state: mockState,
        chatMessages: [
          {
            id: "u1",
            role: "user",
            text: "Create a 2-slide architecture deck",
            ackStage: "model_accepted",
            createdAt: "2026-11-28T00:00:00Z",
          },
        ],
        jsxSnapshot: "",
        jsxFinalized: false,
        snapshotSeq: 0,
        events: [],
      }),
    );

    STREAMED_CHUNKS.forEach((text, i) => {
      setTimeout(
        () => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                type: "event",
                event: {
                  version: 1,
                  runId: 101,
                  attempt: 1,
                  seq: i + 1,
                  revision: 1,
                  event: { type: "jsx.delta", text },
                },
              }),
            );
          }
        },
        40 * (i + 1),
      );
    });
  });

  return { server, wss, received };
}

describe.skipIf(!fs.existsSync(CHROME_PATH) || !fs.existsSync(DIST_CLIENT))(
  "Playwright Real Browser Verification (Solid 2.0 + TanStack Router + oRPC + MessageChannel + Compare)",
  () => {
    it("verifies Home -> /conversations/1 streaming & AI suggestions -> /compare side-by-side -> Mobile tabs", async () => {
      const { server, wss, received } = startFullStackTestServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      });

      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });

        // 1. Home route (/) + @ui-sdk/solid agent bridge verification
        await page.goto(baseUrl, { waitUntil: "load" });
        await page.waitForSelector(".home-card h1", { timeout: 15000 });
        // The agent bridge loads after first paint (idle callback); wait for it, not for luck
        await page.waitForFunction(() => "agent" in window, undefined, { timeout: 15000 });
        expect(await page.locator(".home-card h1").textContent()).toContain(
          "どんなスライドを作りますか",
        );
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        ).toBeLessThanOrEqual(0);

        const homeAgentCheck = await page.evaluate(async () => {
          const w = window as unknown as {
            agent: {
              snapshot(): Array<{
                ref: string;
                component: string;
                label?: string;
                offPage?: boolean;
              }>;
              act(input: {
                steps: Array<{ ref: string; action: string; args?: unknown[] }>;
              }): Promise<{ ok: boolean; error?: { message: string } }>;
            };
          };
          const entries = w.agent.snapshot().filter((e) => !e.offPage && e.component !== "more");
          const unnamed = entries.filter((e) => !e.label).map((e) => `${e.component}:${e.ref}`);
          const labels = entries.map((e) => e.label);

          const fillRes = await w.agent.act({
            steps: [
              { ref: "タイトル（任意）", action: "setValue", args: ["UI SDK Agent Deck"] },
              { ref: "初期プロンプト", action: "setValue", args: ["Solid 2.0 と ui-sdk で作る"] },
            ],
          });
          const confirmBlocked = await w.agent.act({
            steps: [{ ref: "スライド制作を開始", action: "press" }],
          });
          return { unnamed, labels, fillOk: fillRes.ok, confirmBlockedOk: confirmBlocked.ok };
        });
        expect(homeAgentCheck.unnamed).toEqual([]);
        expect(homeAgentCheck.labels).toContain("タイトル（任意）");
        expect(homeAgentCheck.labels).toContain("初期プロンプト");
        expect(homeAgentCheck.labels).toContain("スライド制作を開始");
        expect(homeAgentCheck.labels).toContain("プロンプト比較");
        expect(homeAgentCheck.fillOk).toBe(true);
        expect(homeAgentCheck.confirmBlockedOk).toBe(false);
        expect(await page.getByLabel("タイトル（任意）").inputValue()).toBe("UI SDK Agent Deck");

        // 2. Navigate to /conversations/1 via TanStack Router link wrapped in @ui-sdk/solid Button
        await page.getByRole("link", { name: /#1 Live Streaming Deck/ }).click();
        await page.waitForURL("**/conversations/1**", { timeout: 15000 });
        await page.waitForSelector('iframe.preview-iframe[data-ready="true"]', { timeout: 15000 });

        const iframe = page.frames().find((f) => f.url().includes("preview.html"));
        expect(iframe).toBeDefined();
        await iframe!.waitForSelector(".deck .stage", { timeout: 15000 });

        await iframe!.waitForFunction(
          () => document.querySelector("h2")?.textContent?.includes("Live Chrome Slide"),
          { timeout: 15000 },
        );
        await iframe!.waitForFunction(
          () => document.querySelector(".pager")?.textContent === "1 / 2",
          { timeout: 15000 },
        );

        // Navigate slide via MessageChannel using @ui-sdk/solid ToolbarButton
        await page.getByRole("button", { name: "次のスライド" }).click();
        await iframe!.waitForFunction(
          () => document.querySelector("h2")?.textContent?.includes("Slide Two"),
          { timeout: 15000 },
        );
        expect(await iframe!.locator(".pager").textContent()).toBe("2 / 2");

        // Workers AI suggestion chip fills draft without auto-sending
        await page.waitForSelector(".suggestion-chip", { timeout: 15000 });
        await page.locator(".suggestion-chip").first().click();
        expect(await page.locator(".composer textarea").inputValue()).toBe(
          "2枚目に比較表を追加して",
        );

        // Ending the live run asks the DO once over the socket and is not offered twice
        const endRun = page.getByRole("button", { name: "この Run を終える" });
        await endRun.click();
        await page.waitForSelector('button[disabled]:has-text("この Run を終える")', {
          timeout: 15000,
        });
        expect(received.filter((m) => m.type === "close")).toEqual([
          { type: "close", commandId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
        ]);

        // 3. Navigate to /compare directly via agent.act() on Button-wrapped TanStack Router Link
        const navCompareOk = await page.evaluate(async () => {
          const w = window as unknown as {
            agent: {
              act(input: {
                steps: Array<{ ref: string; action: string; args?: unknown[] }>;
              }): Promise<{ ok: boolean }>;
            };
          };
          const res = await w.agent.act({
            steps: [{ ref: "プロンプト比較", action: "press" }],
          });
          return res.ok;
        });
        expect(navCompareOk).toBe(true);
        await page.waitForURL("**/compare**", { timeout: 15000 });
        const compareAgentOk = await page.evaluate(async () => {
          const w = window as unknown as {
            agent: {
              act(input: {
                steps: Array<{ ref: string; action: string; args?: unknown[] }>;
              }): Promise<{ ok: boolean }>;
            };
          };
          const res = await w.agent.act({
            steps: [
              { ref: "プロンプト A", action: "setValue", args: ["エージェントから更新した案A"] },
              { ref: "構造を比較 & プレビュー更新", action: "press" },
            ],
          });
          return res.ok;
        });
        expect(compareAgentOk).toBe(true);
        await page.waitForSelector(".compare-summary", { timeout: 15000 });
        expect(await page.locator(".compare-summary").textContent()).toContain("+1");
        expect(await page.locator("iframe.preview-iframe").count()).toBe(2);

        // 4. Mobile check (390x844) on /conversations/1 using @ui-sdk/solid Tabs
        await page.goto(`${baseUrl}/conversations/1?tab=chat&slide=0`, { waitUntil: "load" });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForSelector(".mobile-tabs", { timeout: 15000 });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        ).toBeLessThanOrEqual(0);
        await page
          .locator(".mobile-tabs")
          .getByRole("tab", { name: /プレビュー/ })
          .click();
        await page.waitForURL("**tab=preview**", { timeout: 15000 });
        expect(await page.locator("iframe.preview-iframe").isVisible()).toBe(true);

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
        await page.close();
      } finally {
        await browser.close();
        wss.close();
        server.close();
      }
    }, 60_000);

    it("offers Run停止 for a dispatch with no run attached, and says whether a cancel stopped anything", async () => {
      const stuck = { status: "dispatching", activeRun: null, runnerConnection: "offline" };
      let cancels = 0;
      const { server, wss } = startFullStackTestServer({
        state: stuck,
        stub: {
          getState: async () => ({ ...BASE_STATE, ...stuck }),
          markRunCancelled: async () => {
            cancels++;
            return {
              state: { ...BASE_STATE, status: "cancelled", activeRun: null },
              cancelled: cancels === 1,
              cancelledRun: null,
            };
          },
        },
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        const consoleErrors: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        await page.goto(`http://127.0.0.1:${port}/conversations/1`, { waitUntil: "load" });
        await page.waitForSelector(".badge-dispatching", { timeout: 15000 });

        const stop = page.getByRole("button", { name: "Run停止" });
        await stop.waitFor({ timeout: 15000 });
        // Nothing is attached, so there is no runner to interrupt or end
        expect(await page.getByRole("button", { name: "中断" }).count()).toBe(0);
        expect(await page.getByRole("button", { name: "この Run を終える" }).count()).toBe(0);

        const cancelOnce = async () => {
          await stop.click();
          await page.getByRole("button", { name: "停止を実行" }).click();
        };
        await cancelOnce();
        await page.getByText("会話の Run を停止しました").waitFor({ timeout: 15000 });
        // A second cancel (another tab got there first) finds nothing to stop
        await cancelOnce();
        await page.getByText(/^停止する Run はありませんでした/).waitFor({ timeout: 15000 });
        expect(cancels).toBe(2);
        expect(consoleErrors).toEqual([]);
      } finally {
        await browser.close();
        wss.close();
        server.close();
      }
    }, 60_000);

    it("answers a quick edit from the Worker's model and keeps the deep path for live runs", async () => {
      const idle = { status: "idle", activeRun: null, runnerConnection: "offline" };
      const reservations: unknown[][] = [];
      const commits: Array<{ prompt: string; jsx: string; summary: string }> = [];
      const { server, wss } = startFullStackTestServer({
        state: idle,
        quickEditReply:
          "<Slide><Heading>Quick Fixed</Heading><Paragraph>Edited on the Worker.</Paragraph></Slide>",
        stub: {
          reserveDispatch: async (...args: unknown[]) => {
            reservations.push(args);
            return { ok: true };
          },
          releaseDispatch: async () => {},
          commitQuickEdit: async (params: { prompt: string; jsx: string; summary: string }) => {
            commits.push(params);
            return { ok: true, state: { ...BASE_STATE, ...idle, revision: 2 } };
          },
        },
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        const consoleErrors: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        await page.goto(`http://127.0.0.1:${port}/conversations/1`, { waitUntil: "load" });
        await page.waitForSelector(".badge-idle", { timeout: 15000 });
        await page.waitForSelector(".pager-indicator:has-text('1 / 2')", { timeout: 15000 });

        const quick = page.getByRole("button", { name: "⚡ クイック修正" });
        // Nothing to send yet; Gemini is not configured, so there is no model choice
        expect(await quick.isDisabled()).toBe(true);
        expect(await page.getByRole("radiogroup", { name: "クイック修正のモデル" }).count()).toBe(
          0,
        );
        await page.getByRole("radiogroup", { name: "クイック修正の範囲" }).waitFor();

        await page.locator(".composer textarea").fill("見出しを直して");
        await quick.click();
        await page
          .getByText("⚡ クイック修正: スライド 1 を修正しました")
          .waitFor({ timeout: 15000 });
        expect(reservations).toEqual([[expect.stringMatching(/^[0-9a-f-]{36}$/), "editing"]]);
        expect(commits).toHaveLength(1);
        expect(commits[0]!.prompt).toBe("見出しを直して");
        expect(commits[0]!.jsx).toBe(
          '<Deck title="Chrome E2E"><Slide><Heading>Quick Fixed</Heading><Paragraph>Edited on the Worker.</Paragraph></Slide><Slide><Heading>Slide Two</Heading></Slide></Deck>',
        );
        expect(await page.locator(".composer textarea").inputValue()).toBe("");

        // An agent finds the quick edit by name and needs a person's approval to run it
        const agentView = await page.evaluate(async () => {
          const w = window as unknown as {
            agent: {
              snapshot(): Array<{ label?: string }>;
              act(input: {
                steps: Array<{ ref: string; action: string; args?: unknown[] }>;
              }): Promise<{ ok: boolean }>;
            };
          };
          const labels = w.agent.snapshot().map((e) => e.label);
          const blocked = await w.agent.act({
            steps: [{ ref: "⚡ クイック修正", action: "press" }],
          });
          return { labels, blockedOk: blocked.ok };
        });
        expect(agentView.labels).toContain("⚡ クイック修正");
        expect(agentView.labels).toContain("クイック修正の範囲");
        expect(agentView.blockedOk).toBe(false);
        expect(consoleErrors).toEqual([]);
      } finally {
        await browser.close();
        wss.close();
        server.close();
      }
    }, 60_000);

    it("offers no quick edit while a run is live", async () => {
      const { server, wss } = startFullStackTestServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        await page.goto(`http://127.0.0.1:${port}/conversations/1`, { waitUntil: "load" });
        await page.waitForSelector(".badge-running", { timeout: 15000 });
        await page.waitForSelector(".pager-indicator:has-text('1 / 2')", { timeout: 15000 });
        await page.locator(".composer textarea").fill("見出しを直して");
        expect(await page.getByRole("button", { name: "⚡ クイック修正" }).isDisabled()).toBe(true);
        expect(await page.getByRole("button", { name: "追加指示を送信" }).isDisabled()).toBe(false);
      } finally {
        await browser.close();
        wss.close();
        server.close();
      }
    }, 60_000);

    it("measures every slide of the preview, not just the visible one, and spares suraido's small print", async () => {
      const { server, wss } = startFullStackTestServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
        await page.goto(`http://127.0.0.1:${port}/preview.html`, { waitUntil: "load" });
        const items = Array.from(
          { length: 14 },
          (_, i) => `<Item>Point number ${i} with enough words to wrap a little</Item>`,
        ).join("");
        const jsx =
          '<Deck title="t">' +
          '<Slide><Heading>Fine</Heading><Paragraph>Body</Paragraph><Aside>small by design</Aside><Code language="ts">const x = 1;</Code></Slide>' +
          `<Slide><Heading>Overflow</Heading><List>${items}</List></Slide>` +
          '<Slide><Heading>Third</Heading><Step><Paragraph>Revealed later</Paragraph></Step><Callout tone="muted">muted callout</Callout></Slide>' +
          "</Deck>";

        // Talk to the preview the way the host does: a MessageChannel handed over with port.init
        const result = await page.evaluate(async (text) => {
          const channel = new MessageChannel();
          const states: Array<Record<string, unknown>> = [];
          channel.port1.onmessage = (e) => states.push(e.data as Record<string, unknown>);
          window.postMessage({ channel: "suraido-preview", type: "port.init" }, "*", [
            channel.port2,
          ]);
          await new Promise((r) => setTimeout(r, 50));
          channel.port1.postMessage({
            channel: "suraido-preview",
            type: "jsx.snapshot",
            revision: 1,
            text,
            finalized: true,
          });
          const deadline = Date.now() + 5000;
          let last: Record<string, unknown> | undefined;
          while (Date.now() < deadline) {
            last = states.filter((m) => m.type === "deck.state").at(-1);
            if (Array.isArray(last?.layoutIssues) && last.layoutIssues.length > 0) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          const callout = document.querySelector<HTMLElement>(".deck .genui-callout");
          return {
            index: last?.index,
            total: last?.total,
            issues: last?.layoutIssues as Array<{ slideIndex: number; kind: string }>,
            hiddenStages: document.querySelectorAll(".genui-measure .stage").length,
            calloutOnScreen: callout !== null,
          };
        }, jsx);

        expect(result.index).toBe(0);
        expect(result.total).toBe(3);
        expect(result.hiddenStages).toBe(3);
        expect(result.calloutOnScreen).toBe(false);
        // Slide 2 overflows although slide 1 is on screen; nothing else is flagged: the Aside and
        // Code on slide 1 are small by design, and the Callout now has body-size text.
        expect(result.issues.length).toBeGreaterThan(0);
        expect(new Set(result.issues.map((i) => `${i.slideIndex}:${i.kind}`))).toEqual(
          new Set(["1:clip_bottom"]),
        );
      } finally {
        await browser.close();
        wss.close();
        server.close();
      }
    }, 30_000);
  },
);
