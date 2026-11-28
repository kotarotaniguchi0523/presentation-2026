import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vite-plus/test";
import { WebSocketServer } from "ws";

const CHROME_PATH = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const DIST_CLIENT = path.resolve(
  import.meta.dirname,
  "../.cloudflare/output/v1/workers/default/assets",
);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

function startFullStackTestServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          centralRepo: "owner/central",
          allowedTargetRepos: ["owner/repo-a", "owner/repo-b"],
          user: "test@example.com",
        }),
      );
      return;
    }
    if (url.pathname === "/api/conversations") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          conversations: [
            {
              issueNumber: 1,
              title: "Live Streaming Deck",
              htmlUrl: "https://github.com/owner/central/issues/1",
              state: "open",
              updatedAt: "2026-11-28T00:00:00Z",
            },
          ],
        }),
      );
      return;
    }

    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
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
    if (url.pathname.startsWith("/assets/")) {
      headers["Access-Control-Allow-Origin"] = "*";
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });

  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    // Send initial snapshot followed by live streamed JSX deltas through the real React -> MessageChannel -> suraido.js pipeline
    ws.send(
      JSON.stringify({
        type: "snapshot",
        fullReload: true,
        state: {
          conversationId: "repo-1:1",
          repositoryId: "repo-1",
          issueNumber: 1,
          issueUrl: "https://github.com/owner/central/issues/1",
          title: "Live Streaming Deck",
          targetRepos: ["owner/repo-a"],
          activeRun: { repositoryId: "repo-1", runId: 101, attempt: 1 },
          lastCheckpointRun: null,
          status: "running",
          runnerConnection: "online",
          revision: 1,
          lastSeq: 0,
          persistence: {
            sessionSaved: "unknown",
            artifactSaved: "unknown",
            artifactUrl: null,
            artifactId: null,
            artifactChecksum: null,
            sourceArtifactUrl: null,
          },
          updatedAt: "2026-11-28T00:00:00Z",
        },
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

    const chunks = [
      '<Deck title="Chrome E2E"><Slide><Heading>Live Chrome ',
      "Slide</Heading><Paragraph>Streamed over MessageChannel.</Paragraph></Slide>",
      "<Slide><Heading>Slide Two</Heading></Slide></Deck>",
    ];
    chunks.forEach((text, i) => {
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

  return { server, wss };
}

describe.skipIf(!fs.existsSync(CHROME_PATH) || !fs.existsSync(DIST_CLIENT))(
  "Playwright Real Browser Verification (Desktop & Mobile + MessageChannel)",
  () => {
    it("streams JSX over WebSocket -> React -> MessageChannel -> sandboxed suraido.js iframe cleanly on desktop and mobile", async () => {
      const { server, wss } = startFullStackTestServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
      });

      try {
        // --- Desktop check (1280x800) ---
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });

        await page.goto(baseUrl, { waitUntil: "load" });
        await page.waitForSelector(".topbar-brand", { timeout: 15000 });
        await page.waitForSelector("iframe.preview-iframe", { timeout: 15000 });

        const desktopOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(desktopOverflow).toBeLessThanOrEqual(0);
        expect(await page.locator(".topbar-brand").textContent()).toContain(
          "GitHub-native Generative Agent",
        );

        const iframe = page.frames().find((f) => f.url().includes("preview.html"));
        expect(iframe).toBeDefined();
        await iframe!.waitForSelector(".deck .stage", { timeout: 15000 });

        // Click conversation #1 -> triggers real WebSocket -> React -> MessageChannel -> suraido.js streaming!
        await page.getByRole("button", { name: /#1 Live Streaming Deck/ }).click();

        await iframe!.waitForFunction(
          () => document.querySelector("h2")?.textContent?.includes("Live Chrome Slide"),
          { timeout: 15000 },
        );
        await iframe!.waitForFunction(
          () => document.querySelector(".pager")?.textContent === "1 / 2",
          { timeout: 15000 },
        );

        // Verify next button navigates via MessageChannel without remounting
        await page.getByRole("button", { name: "次へ →" }).click();
        await iframe!.waitForFunction(
          () => document.querySelector("h2")?.textContent?.includes("Slide Two"),
          { timeout: 15000 },
        );
        expect(await iframe!.locator(".pager").textContent()).toBe("2 / 2");

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);

        // --- Mobile check (390x844) ---
        await page.setViewportSize({ width: 390, height: 844 });
        const mobileOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(mobileOverflow).toBeLessThanOrEqual(0);
        expect(await page.locator(".mobile-tabs").isVisible()).toBe(true);
        await page
          .locator(".mobile-tabs")
          .getByRole("button", { name: /プレビュー/ })
          .click();
        expect(await page.locator("iframe.preview-iframe").isVisible()).toBe(true);

        await page.close();
      } finally {
        await browser.close();
        wss.close();
        server.close();
      }
    }, 60_000);
  },
);
