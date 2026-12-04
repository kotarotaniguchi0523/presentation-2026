import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright-core";
import { describe, expect, it } from "vite-plus/test";
import { buildStaticSlideHtml, type ExportViewer } from "../src/slides/export-html";

const CHROME_PATH = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
const DIST_CLIENT = path.resolve(
  import.meta.dirname,
  "../.cloudflare/output/v1/workers/default/assets",
);
const VIEWER_FILE = path.join(DIST_CLIENT, "export-viewer.json");

const JSX =
  '<Deck title="Export check" theme="dolch">' +
  '<Slide path="intro"><Heading>Hello export</Heading><Lead>Lead line</Lead>' +
  "<List><Item>One point</Item><Item>Another point</Item></List>" +
  '<Callout tone="accent">Callout text</Callout><Paragraph>Body <script>window.pwned = 1</script></Paragraph></Slide>' +
  '<Slide path="steps"><Heading>Second</Heading><List><Step><Item>first reveal</Item></Step><Step><Item>second reveal</Item></Step></List></Slide>' +
  '<Slide path="media"><Heading>Media</Heading>' +
  '<Image src="https://evil.example/x.png" alt="untrusted" />' +
  '<Image src="https://images.example.com/a.png" alt="allowed" /></Slide>' +
  "</Deck>";

/** What a viewer of slide 1 sees: type, colour, box and place of each part, in stage pixels. */
function measureIntro(page: Page) {
  return page.evaluate(() => {
    const pick = (selector: string) => {
      const el = document.querySelector<HTMLElement>(`.deck .stage ${selector}`);
      if (!el) return null;
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        text: el.textContent,
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        fontFamily: s.fontFamily,
        lineHeight: s.lineHeight,
        color: s.color,
        background: s.backgroundColor,
        padding: s.padding,
        rect: [r.x, r.y, r.width, r.height].map(Math.round),
      };
    };
    return {
      pager: document.querySelector(".deck .pager")?.textContent,
      slide: pick(".suraido-pad"),
      h2: pick("h2"),
      lead: pick(".suraido-lead"),
      li: pick("li"),
      callout: pick(".genui-callout"),
      paragraph: pick("p:not(.suraido-lead)"),
    };
  });
}

function serveStatic(root: string) {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
  };
  return http.createServer((req, res) => {
    const file = path.join(root, new URL(req.url ?? "/", "http://x").pathname);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
}

describe.skipIf(!fs.existsSync(CHROME_PATH) || !fs.existsSync(VIEWER_FILE))(
  "Exported HTML in a real browser",
  () => {
    it("opens offline from a file and renders the deck with suraido.js, as the preview does", async () => {
      const viewer: ExportViewer = JSON.parse(fs.readFileSync(VIEWER_FILE, "utf8"));
      const built = await buildStaticSlideHtml(JSX, viewer, {
        allowedImageHosts: ["images.example.com"],
      });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slide-export-"));
      const file = path.join(dir, "deck.html");
      fs.writeFileSync(file, built.html);
      const fileUrl = pathToFileURL(file).href;

      const server = serveStatic(DIST_CLIENT);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        args: ["--no-sandbox"],
      });
      try {
        // Offline: anything the export asks of the network is refused and recorded.
        const viewport = { width: 1280, height: 720 };
        const page = await (await browser.newContext({ viewport })).newPage();
        const outbound = new Set<string>();
        await page.route(/^https?:/, (route) => {
          outbound.add(route.request().url());
          return route.abort();
        });
        const problems: string[] = [];
        page.on("pageerror", (err) => problems.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") problems.push(msg.text());
        });
        await page.goto(fileUrl);
        await page.waitForSelector(".deck .stage .suraido-pad h2");

        expect(await page.title()).toBe("Export check");
        const exported = await measureIntro(page);
        expect(exported.pager).toBe("1 / 3");
        expect(exported.h2?.text).toBe("Hello export");
        expect(exported.callout?.text).toBe("Callout text");
        expect(await page.evaluate(() => "pwned" in window)).toBe(false);

        // The live preview, fed the same JSX the way the host feeds it, draws the same slide.
        const preview = await (await browser.newContext({ viewport })).newPage();
        await preview.route(/^https?:/, (route) =>
          route.request().url().startsWith(`http://127.0.0.1:${port}/`)
            ? route.continue()
            : route.abort(),
        );
        await preview.goto(`http://127.0.0.1:${port}/preview.html`);
        await preview.evaluate((text) => {
          window.postMessage(
            {
              channel: "suraido-preview",
              type: "jsx.snapshot",
              revision: 1,
              text,
              finalized: true,
            },
            "*",
          );
        }, JSX);
        await preview.waitForSelector(".deck .stage .suraido-pad h2");
        expect(exported).toEqual(await measureIntro(preview));
        expect(exported.h2?.fontSize).toBe(
          await preview.evaluate(() => getComputedStyle(document.querySelector("h2")!).fontSize),
        );
        await preview.close();

        // Keys move through slides and reveals; the URL keeps the place.
        await page.keyboard.press("ArrowRight");
        await page.waitForFunction(() => document.querySelector(".pager")?.textContent === "2 / 3");
        const shown = () => page.locator(".deck .stage .step[data-shown]").count();
        expect(await shown()).toBe(0);
        await page.keyboard.press("ArrowRight");
        await expect.poll(shown).toBe(1);
        expect(await page.evaluate(() => location.hash)).toBe("#steps.1");

        await page.keyboard.press("o");
        expect(await page.locator(".deck .overview .sheet").count()).toBe(3);
        await page.keyboard.press("Escape");

        // Opened at a position, it starts there.
        await page.goto(`${fileUrl}#media`);
        await page.waitForFunction(() => document.querySelector(".pager")?.textContent === "3 / 3");
        expect(await page.locator(".deck .genui-blocked-media").textContent()).toBe(
          "Blocked image URL (untrusted)",
        );
        expect(
          await page
            .locator(".deck img")
            .evaluateAll((imgs) => imgs.map((i) => i.getAttribute("alt"))),
        ).toEqual(["allowed"]);
        await expect.poll(() => [...outbound]).toEqual(["https://images.example.com/a.png"]);
        // The allowed image was refused by the test's network, not by the file's policy.
        expect(problems.filter((p) => !p.includes("ERR_FAILED"))).toEqual([]);
      } finally {
        await browser.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  },
);
