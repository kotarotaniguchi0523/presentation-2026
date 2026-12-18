import { ORPCError } from "@orpc/client";
import { describe, expect, it } from "vite-plus/test";
import { compareSlideDecks } from "../src/slides/compare";
import { buildStaticSlideHtml } from "../src/slides/export-html";
import { suggestNextPrompts } from "../src/worker/suggestions";
import { putCheckpoint } from "./helpers/fake-do";
import { createWorkerHarness, exportViewerAssets, TEST_EXPORT_VIEWER } from "./helpers/worker";

describe("Phase B TDD: oRPC + Hono integration, Workers AI suggestions, and prompt comparison", () => {
  it("analyzes and compares two slide JSX candidates using ingenui core parser", () => {
    const jsxA =
      '<Deck title="Draft A" theme="olivia">' +
      "<Slide><Heading>Intro</Heading><Paragraph>Overview</Paragraph></Slide>" +
      "<Slide><Heading>Details</Heading><List><Item>One</Item><Item>Two</Item></List></Slide>" +
      "</Deck>";
    const jsxB =
      '<Deck title="Draft B" theme="dolch">' +
      "<Slide><Heading>Intro</Heading><Paragraph>Sharper intro</Paragraph><script>bad()</script></Slide>" +
      "<Slide><Heading>Architecture</Heading><Comparison><Column><Paragraph>L</Paragraph></Column><Column><Paragraph>R</Paragraph></Column></Comparison></Slide>" +
      '<Slide><Heading>Summary</Heading><Stat value="3x" label="faster" /></Slide>' +
      "</Deck>";

    const result = compareSlideDecks(
      { label: "Prompt A", prompt: "簡潔にまとめて", jsx: jsxA },
      { label: "Prompt B", prompt: "図解と比較を増やして", jsx: jsxB },
    );

    expect(result.left.title).toBe("Draft A");
    expect(result.left.theme).toBe("olivia");
    expect(result.left.slideCount).toBe(2);
    expect(result.left.errorCount).toBe(0);
    expect(result.left.headings).toEqual(["Intro", "Details"]);

    expect(result.right.title).toBe("Draft B");
    expect(result.right.theme).toBe("dolch");
    expect(result.right.slideCount).toBe(3);
    expect(result.right.errorCount).toBeGreaterThan(0);
    expect(result.right.headings).toEqual(["Intro", "Architecture", "Summary"]);

    expect(result.diff.slideCountDelta).toBe(1);
    expect(result.diff.sharedHeadings).toEqual(["Intro"]);
    expect(result.diff.onlyInLeftHeadings).toEqual(["Details"]);
    expect(result.diff.onlyInRightHeadings).toEqual(["Architecture", "Summary"]);
  });

  it("generates next-prompt suggestions via Workers AI binding and falls back cleanly when AI is absent", async () => {
    const mockAi = {
      async run() {
        return {
          response: JSON.stringify([
            "2枚目の比較表にコスト軸を追加して",
            "全体の文字量を2割減らしてシンプルにして",
            "最後にまとめスライドを1枚追加して",
          ]),
        };
      },
    } as unknown as Ai;

    const aiRes = await suggestNextPrompts(
      {
        title: "Architecture Deck",
        lastPrompt: "構成を作って",
        currentSlideHeading: "Comparison",
        slideCount: 3,
      },
      mockAi,
    );
    expect(aiRes.source).toBe("workers-ai");
    expect(aiRes.suggestions).toHaveLength(3);
    expect(aiRes.suggestions[0]).toContain("コスト");

    const fallbackRes = await suggestNextPrompts(
      {
        title: "Architecture Deck",
        lastPrompt: "構成を作って",
        slideCount: 0,
      },
      undefined,
    );
    expect(fallbackRes.source).toBe("fallback");
    expect(fallbackRes.suggestions.length).toBeGreaterThanOrEqual(2);
  });

  it("serves typed oRPC procedures behind Hono Access auth, SPA fallback, and COOP/COEP headers", async () => {
    const mockAssets = {
      async fetch(input: RequestInfo | URL) {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        const body =
          url.pathname === "/preview.html"
            ? "preview"
            : url.pathname.startsWith("/assets/")
              ? "js"
              : "app";
        return new Response(body, { headers: { "X-Asset-Path": url.pathname } });
      },
    } as unknown as Fetcher;
    const h = await createWorkerHarness({
      env: {
        ASSETS: mockAssets,
        AI: {
          async run() {
            return {
              response: JSON.stringify(["次スライドに図解を追加して", "要点を3つに絞って"]),
            };
          },
        } as unknown as Ai,
        GITHUB_CENTRAL_OWNER: "myorg",
        ALLOWED_TARGET_REPOS: "myorg/repo-a,myorg/repo-b",
      },
      github: {
        async listConversationIssues() {
          return [
            {
              issueNumber: 7,
              title: "Existing Deck",
              htmlUrl: "https://github.com/myorg/central/issues/7",
              state: "open",
              updatedAt: "",
            },
          ];
        },
      },
    });

    await expect(h.anonymousClient.config.get()).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(await h.client.config.get()).toEqual({
      centralRepo: "myorg/central",
      allowedTargetRepos: ["myorg/repo-a", "myorg/repo-b"],
      user: "owner@example.com",
      workersAiEnabled: true,
      // Gemini and Claude stay off until the owner sets GEMINI_API_KEY or binds CLAUDE
      quickEdit: {
        workersAiModel: "@cf/google/gemma-4-26b-a4b-it",
        geminiModel: null,
        claudeModel: null,
      },
    });
    expect((await h.client.conversations.list()).conversations.map((c) => c.issueNumber)).toEqual([
      7,
    ]);

    await expect(
      h.client.conversations.create({
        title: "Bad Repo",
        prompt: "Inspect secret repo",
        messageId: "m-bad",
        targetRepos: ["evil/repo"],
      }),
    ).rejects.toBeInstanceOf(ORPCError);

    const created = await h.client.conversations.create({
      title: "oRPC Deck",
      prompt: "Create slides",
      messageId: "m-1",
      targetRepos: ["myorg/repo-a"],
    });
    expect(created.issue.issueNumber).toBe(12);
    expect(created.state.status).toBe("dispatching");

    const fetched = await h.client.conversations.get({ issueNumber: 12 });
    expect(fetched).toMatchObject({
      state: { issueNumber: 12, title: "oRPC Deck", targetRepos: ["myorg/repo-a"] },
      jsx: "",
      jsxFinalized: false,
      chatMessages: [{ id: "m-1", role: "user", text: "Create slides" }],
    });
    await expect(h.client.conversations.get({ issueNumber: 99 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      cause: { response: { status: 404 } },
    });
    await expect(h.client.conversations.reconcile({ issueNumber: 99 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      cause: { response: { status: 404 } },
    });

    const suggestions = await h.client.suggestions.next({
      title: "oRPC Deck",
      lastPrompt: "Create slides",
      slideCount: 1,
    });
    expect(suggestions).toMatchObject({
      source: "workers-ai",
      suggestions: ["次スライドに図解を追加して", "要点を3つに絞って"],
    });

    const compared = await h.client.compare.analyze({
      left: { label: "A", prompt: "p1", jsx: "<Deck><Slide><Heading>H1</Heading></Slide></Deck>" },
      right: {
        label: "B",
        prompt: "p2",
        jsx: "<Deck><Slide><Heading>H1</Heading></Slide><Slide><Heading>H2</Heading></Slide></Deck>",
      },
    });
    expect(compared.diff.slideCountDelta).toBe(1);

    // SPA routes get cross-origin isolation for Moonshine; the preview frame is credentialless so
    // ordinary https images load inside it; assets are shareable with the sandboxed frame.
    const spa = await h.fetch(new Request("https://agent.example/conversations/8"));
    expect(spa.headers.get("X-Asset-Path")).toBe("/index.html");
    expect(spa.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(spa.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");

    const preview = await h.fetch(new Request("https://agent.example/preview.html"));
    expect(preview.headers.get("X-Asset-Path")).toBe("/preview.html");
    expect(preview.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(preview.headers.get("Cross-Origin-Embedder-Policy")).toBe("credentialless");
    expect(preview.headers.get("Cross-Origin-Opener-Policy")).toBeNull();

    const asset = await h.fetch(new Request("https://agent.example/assets/main.js"));
    expect(asset.headers.get("X-Asset-Path")).toBe("/assets/main.js");
    expect(asset.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(asset.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(asset.headers.get("Cross-Origin-Embedder-Policy")).toBeNull();
  });
});

describe("finalize and export", () => {
  const JSX = "<Deck><Slide><Heading>Saved</Heading></Slide></Deck>";

  /** A conversation whose run streamed JSX, completed and (optionally) was settled by GitHub. */
  async function withFinishedRun(
    options: Parameters<typeof createWorkerHarness>[0] = {},
    settle = true,
  ) {
    const h = await createWorkerHarness({
      ...options,
      env: { ASSETS: exportViewerAssets().assets, ...options.env },
      github: {
        async getWorkflowRun(runId) {
          return { runId, attempt: 1, status: "completed", conclusion: "success", htmlUrl: "" };
        },
        ...options.github,
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const coord = h.conversation(12);
    const attachment = { role: "runner" as const, connectedAt: "", runId: 7001, attempt: 1 };
    const runner = {
      send() {},
      close() {},
      serializeAttachment() {},
      deserializeAttachment: () => attachment,
    };
    coord.attachSocket(runner, attachment);
    const send = (msg: unknown) => coord.handleWebSocketMessage(runner, JSON.stringify(msg));
    send({ type: "runner.hello", runId: 7001, attempt: 1, resumed: false });
    send({
      type: "runner.event",
      eventId: "e-1",
      runId: 7001,
      attempt: 1,
      revision: 1,
      payload: { type: "jsx.delta", text: JSX },
    });
    expect((await putCheckpoint(coord, coord.getState()!.activeRun!)).status).toBe(200);
    const finish = () =>
      send({
        type: "runner.complete",
        runId: 7001,
        attempt: 1,
        exitCode: 0,
        sessionCheckpoint: "uploaded",
        finalJsx: JSX,
      });
    if (settle) {
      finish();
      await h.client.conversations.reconcile({ issueNumber: 12 });
    }
    return { h, coord, finish };
  }

  it("saves the HTML and JSX as Issue Artifacts and records them on the conversation", async () => {
    const { h } = await withFinishedRun();
    const res = await h.client.conversations.finalize({ issueNumber: 12 });
    expect(res).toMatchObject({
      issueArtifactsSupported: true,
      usedActionsArtifactFallback: false,
      artifact: { slideCount: 1 },
      state: {
        status: "idle",
        persistence: {
          artifactSaved: "saved",
          artifactId: "art-1",
          artifactChecksum: res.artifact.checksumSha256,
          sourceArtifactUrl: "https://github.com/owner/central/issues/12#artifact",
        },
      },
    });
    expect(h.calls.savedArtifacts.map((a) => [a.name, a.type])).toEqual([
      ["slides-rev-1.html", "embedded_html"],
      ["slides-rev-1.jsx", "generic"],
    ]);
    expect(h.calls.savedArtifacts[1]?.body).toBe(JSX);
    // The saved page is the current JSX rendered by the bundled suraido.js viewer.
    const exported = await buildStaticSlideHtml(JSX, TEST_EXPORT_VIEWER);
    expect(h.calls.savedArtifacts[0]?.body).toBe(exported.html);
    expect(res.artifact).toEqual(exported);
  });

  it("falls back to the run's Actions artifact when Issue Artifacts are unavailable", async () => {
    const { h } = await withFinishedRun({
      github: {
        async saveIssueArtifact() {
          return { supported: false, artifactId: null, htmlUrl: null, fallbackRequired: true };
        },
        async listRunArtifacts(runId) {
          return [
            {
              id: "old",
              name: `slide-source-run-${runId}`,
              expired: true,
              archiveDownloadUrl: "https://x/old",
            },
            {
              id: "a-55",
              name: `slide-source-run-${runId}`,
              expired: false,
              archiveDownloadUrl: "https://x/55",
            },
          ];
        },
      },
    });
    const res = await h.client.conversations.finalize({ issueNumber: 12 });
    expect(res).toMatchObject({
      issueArtifactsSupported: false,
      usedActionsArtifactFallback: true,
      state: {
        persistence: {
          artifactSaved: "saved",
          artifactId: "a-55",
          sourceArtifactUrl: "https://x/55",
          artifactUrl: "https://github.com/owner/central/actions/runs/7001",
        },
      },
    });
  });

  it("records a failed save when neither Issue nor Actions artifacts exist", async () => {
    const { h } = await withFinishedRun({
      github: {
        async saveIssueArtifact() {
          return { supported: false, artifactId: null, htmlUrl: null, fallbackRequired: true };
        },
      },
    });
    const res = await h.client.conversations.finalize({ issueNumber: 12 });
    expect(res.usedActionsArtifactFallback).toBe(false);
    expect(res.state.persistence.artifactSaved).toBe("failed");
  });

  it("refuses to save while Pi is still streaming, but allows it once finalizing", async () => {
    const { h, finish } = await withFinishedRun({}, false);
    await expect(h.client.conversations.finalize({ issueNumber: 12 })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Wait for the run to finish before saving",
      data: { error: "run_in_progress" },
      cause: { response: { status: 409 } },
    });
    expect(h.calls.savedArtifacts).toHaveLength(0);

    finish();
    const res = await h.client.conversations.finalize({ issueNumber: 12 });
    expect(res.state).toMatchObject({
      status: "finalizing",
      persistence: { artifactSaved: "saved" },
    });
  });

  it("rejects a save that a newer run overtook while it was uploading", async () => {
    let startNewRun = () => {};
    const { h, finish } = await withFinishedRun(
      {
        github: {
          async saveIssueArtifact(params) {
            if (params.type === "embedded_html") startNewRun();
            return { supported: true, artifactId: "x", htmlUrl: null, fallbackRequired: false };
          },
        },
      },
      false,
    );
    finish(); // finalizing: saving is allowed and is built from run 7001
    startNewRun = () => {
      const coord = h.conversation(12);
      coord.reconcileCompletedRun(7001, 1, "success");
      coord.reserveDispatch("m-2");
      coord.registerDispatchedRun({
        runRef: { repositoryId: "999888", runId: 8000, attempt: 1 },
        initialPromptMessageId: "m-2",
        initialPromptText: "next",
      });
    };
    await expect(h.client.conversations.finalize({ issueNumber: 12 })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Slides changed while saving; save again to record the latest revision",
      data: { error: "stale_persistence_rejected" },
    });
    expect(h.conversation(12).getState()!.persistence.artifactSaved).toBe("unknown");
  });

  it("refuses to save an empty deck and an unknown conversation", async () => {
    const h = await createWorkerHarness();
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    h.conversation(12).markRunCancelled();
    await expect(h.client.conversations.finalize({ issueNumber: 12 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(h.client.conversations.finalize({ issueNumber: 99 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("downloads the current JSX and a static HTML build with safe headers", async () => {
    const { h } = await withFinishedRun();
    const headers = { "Cf-Access-Jwt-Assertion": h.accessJwt };
    const jsx = await h.fetch(
      new Request("https://agent.example/api/conversations/12/export/jsx", { headers }),
    );
    expect(await jsx.text()).toBe(JSX);
    expect(jsx.headers.get("Content-Disposition")).toBe(
      'attachment; filename="slides-issue-12-rev-1.jsx"',
    );
    expect(jsx.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const html = await h.fetch(
      new Request("https://agent.example/api/conversations/12/export/html", { headers }),
    );
    const exported = await buildStaticSlideHtml(JSX, TEST_EXPORT_VIEWER);
    expect(await html.text()).toBe(exported.html);
    expect(html.headers.get("Content-Security-Policy")).toBe(exported.contentSecurityPolicy);
    expect(html.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(html.headers.get("Content-Disposition")).toBe(
      'attachment; filename="slides-issue-12-rev-1.html"',
    );

    for (const path of ["/api/conversations/99/export/jsx", "/api/conversations/12/export/pdf"]) {
      const res = await h.fetch(new Request(`https://agent.example${path}`, { headers }));
      expect(res.status, path).toBe(path.includes("99") ? 404 : 400);
    }
    const anonymous = await h.fetch(
      new Request("https://agent.example/api/conversations/12/export/jsx"),
    );
    expect(anonymous.status).toBe(401);
  });

  it("takes the viewer from the deployed assets, and saves nothing when it is not there", async () => {
    const served = exportViewerAssets();
    const { h } = await withFinishedRun({ env: { ASSETS: served.assets } });
    await h.client.conversations.finalize({ issueNumber: 12 });
    expect(served.requested).toEqual(["https://agent.example.workers.dev/export-viewer.json"]);

    const cases = [
      // The SPA fallback answers a missing file with index.html and a 200.
      {
        assets: { fetch: async () => new Response("<!doctype html><div id=root></div>") },
        message: "The HTML export viewer is missing from the build (200)",
      },
      {
        assets: exportViewerAssets({ js: "only" }).assets,
        message: "The HTML export viewer is missing from the build (200)",
      },
      {
        assets: { fetch: async () => new Response("gone", { status: 404 }) },
        message: "The HTML export viewer is missing from the build (404)",
      },
      { assets: undefined, message: "No static assets bound; the HTML export needs its viewer" },
    ];
    for (const { assets, message } of cases) {
      const { h: broken } = await withFinishedRun({
        env: { ASSETS: assets as unknown as Fetcher },
      });
      await expect(broken.client.conversations.finalize({ issueNumber: 12 })).rejects.toMatchObject(
        { code: "INTERNAL_SERVER_ERROR" },
      );
      expect(broken.calls.savedArtifacts).toHaveLength(0);
      const download = await broken.fetch(
        new Request("https://agent.example/api/conversations/12/export/html", {
          headers: { "Cf-Access-Jwt-Assertion": broken.accessJwt },
        }),
      );
      expect([download.status, await download.json()]).toEqual([
        502,
        { error: "internal_error", message },
      ]);
    }
  });
});
