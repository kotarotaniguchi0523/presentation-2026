import { DatabaseSync } from "node:sqlite";
import { createORPCClient, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { ConversationCoordinator } from "../src/session/conversation-do";
import type { SqlStorageLike } from "../src/session/storage";
import { compareSlideDecks } from "../src/slides/compare";
import { JwksCache } from "../src/worker/auth";
import type { GitHubClient } from "../src/worker/github";
import { createWorkerApp, type WorkerEnv } from "../src/worker/index";
import type { AppRouter } from "../src/worker/orpc";
import { suggestNextPrompts } from "../src/worker/suggestions";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function jsonB64(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const input = `${jsonB64(header)}.${jsonB64(payload)}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(input)),
  );
  return `${input}.${toBase64Url(sig)}`;
}

function createMockDoNamespace() {
  const map = new Map<string, ConversationCoordinator>();
  const getOrCreate = (name: string) => {
    let coord = map.get(name);
    if (!coord) {
      const db = new DatabaseSync(":memory:");
      const sql: SqlStorageLike = {
        exec(query: string, ...bindings: unknown[]) {
          const stmt = db.prepare(query);
          if (/^\s*SELECT\b/i.test(query)) {
            const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
            return { toArray: () => rows, one: () => rows[0]! };
          }
          stmt.run(...(bindings as never[]));
          return { toArray: () => [], one: () => ({}) };
        },
      };
      coord = new ConversationCoordinator({
        storage: { sql },
        acceptWebSocket() {},
        getWebSockets: () => [],
      });
      map.set(name, coord);
    }
    return coord;
  };
  return {
    idFromName(name: string) {
      return { toString: () => name } as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const coord = getOrCreate(id.toString());
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input, init);
          return coord.handleFetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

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

  it("serves typed oRPC procedures behind Hono Access auth, preserves DO WebSockets, SPA fallback, and COOP/COEP headers", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pubJwk = {
      ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)),
      kid: "orpc-kid-1",
      alg: "RS256",
      use: "sig",
    };
    const jwksCache = new JwksCache(
      async () => new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 }),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = await signJwt(
      keyPair.privateKey,
      { alg: "RS256", kid: "orpc-kid-1" },
      {
        iss: "https://myteam.cloudflareaccess.com",
        aud: ["access-aud-1"],
        sub: "user-1",
        email: "alice@example.com",
        exp: nowSec + 300,
      },
    );

    const mockGitHub: GitHubClient = {
      async listConversationIssues() {
        return [
          {
            issueNumber: 7,
            title: "Existing Deck",
            htmlUrl: "https://github.com/myorg/central/issues/7",
            state: "open",
            updatedAt: "2026-11-28T00:00:00Z",
          },
        ];
      },
      async createConversationIssue(params) {
        return {
          issueNumber: 8,
          title: params.title,
          htmlUrl: "https://github.com/myorg/central/issues/8",
          state: "open",
          updatedAt: "2026-11-28T00:00:00Z",
        };
      },
      async dispatchWorkflow() {
        return { repositoryId: "999", runId: 5001, attempt: 1 };
      },
      async getWorkflowRun(runId) {
        return {
          runId,
          attempt: 1,
          status: "in_progress",
          conclusion: null,
          htmlUrl: "https://github.com/myorg/central/actions/runs/5001",
        };
      },
      async cancelWorkflowRun() {},
      async saveIssueArtifact() {
        return {
          supported: true,
          artifactId: "art-1",
          htmlUrl: "https://github.com/art/1",
          fallbackRequired: false,
        };
      },
      async listRunArtifacts() {
        return [];
      },
    };

    const mockAssets: Fetcher = {
      async fetch(input: RequestInfo | URL) {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname === "/preview.html") {
          return new Response("<!doctype html><html>preview</html>", {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        if (url.pathname.startsWith("/assets/")) {
          return new Response("console.log('ok')", {
            headers: { "Content-Type": "application/javascript; charset=utf-8" },
          });
        }
        return new Response("<!doctype html><html>app</html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    } as unknown as Fetcher;

    const env: WorkerEnv = {
      CONVERSATION_SESSION: createMockDoNamespace(),
      ASSETS: mockAssets,
      AI: {
        async run() {
          return { response: JSON.stringify(["次スライドに図解を追加して", "要点を3つに絞って"]) };
        },
      } as unknown as Ai,
      GITHUB_TOKEN: "test-token",
      GITHUB_CENTRAL_REPO_ID: "999",
      GITHUB_CENTRAL_OWNER: "myorg",
      GITHUB_CENTRAL_REPO: "central",
      GITHUB_WORKFLOW_FILE: "agent.lock.yml",
      GITHUB_WORKFLOW_REF: "main",
      ALLOWED_TARGET_REPOS: "myorg/repo-a,myorg/repo-b",
      OIDC_AUDIENCE: "https://agent.example/runner",
      CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
      CF_ACCESS_AUD: "access-aud-1",
    };

    const app = createWorkerApp({
      jwksCache,
      githubFactory: () => mockGitHub,
      nowSec: () => nowSec,
    });

    const createClient = (headers?: Record<string, string>): RouterClient<AppRouter> =>
      createORPCClient(
        new RPCLink({
          url: "https://agent.example/rpc",
          headers,
          fetch: async (request) => app.fetch(request, env),
        }),
      );

    // 1. Unauthenticated oRPC call is rejected by Hono Access middleware
    const unauthClient = createClient();
    await expect(unauthClient.config.get()).rejects.toBeDefined();

    // 2. Authenticated oRPC procedures work end-to-end
    const client = createClient({ "Cf-Access-Jwt-Assertion": accessToken });
    const cfg = await client.config.get();
    expect(cfg).toEqual({
      centralRepo: "myorg/central",
      allowedTargetRepos: ["myorg/repo-a", "myorg/repo-b"],
      user: "alice@example.com",
      workersAiEnabled: true,
    });

    const list = await client.conversations.list();
    expect(list.conversations[0]?.issueNumber).toBe(7);

    // 3. Disallowed repo throws typed ORPCError("FORBIDDEN")
    await expect(
      client.conversations.create({
        title: "Bad Repo",
        prompt: "Inspect secret repo",
        messageId: "m-bad",
        targetRepos: ["evil/repo"],
      }),
    ).rejects.toBeInstanceOf(ORPCError);

    // 4. Valid conversation create + get + suggestions + compare
    const created = await client.conversations.create({
      title: "oRPC Deck",
      prompt: "Create slides",
      messageId: "m-1",
      targetRepos: ["myorg/repo-a"],
    });
    expect(created.issue.issueNumber).toBe(8);
    expect(created.state?.status).toBe("dispatching");

    const fetched = await client.conversations.get({ issueNumber: 8 });
    expect(fetched.state.issueNumber).toBe(8);

    const suggestions = await client.suggestions.next({
      title: "oRPC Deck",
      lastPrompt: "Create slides",
      slideCount: 1,
    });
    expect(suggestions.source).toBe("workers-ai");
    expect(suggestions.suggestions).toEqual(["次スライドに図解を追加して", "要点を3つに絞って"]);

    const compared = await client.compare.analyze({
      left: { label: "A", prompt: "p1", jsx: "<Deck><Slide><Heading>H1</Heading></Slide></Deck>" },
      right: {
        label: "B",
        prompt: "p2",
        jsx: "<Deck><Slide><Heading>H1</Heading></Slide><Slide><Heading>H2</Heading></Slide></Deck>",
      },
    });
    expect(compared.diff.slideCountDelta).toBe(1);

    // 5. SPA routes & preview/assets carry Cross-Origin Isolation headers for Moonshine WASM
    const spaRes = await app.fetch(new Request("https://agent.example/conversations/8"), env);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(spaRes.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");

    const previewRes = await app.fetch(new Request("https://agent.example/preview.html"), env);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");

    const assetRes = await app.fetch(new Request("https://agent.example/assets/main.js"), env);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
  });
});
