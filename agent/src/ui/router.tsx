import {
  Link,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
} from "@tanstack/solid-router";
import { useQuery, type QueryClient } from "@tanstack/solid-query";
import { Toggle } from "@ui-sdk/solid/toggle";
import { For, Loading, Show, createSignal } from "solid-js";
import type { AppOrpcUtils } from "./orpc-client";
import { ComparePromptsPage } from "./pages/ComparePage";
import { ConversationWorkspacePage } from "./pages/ConversationPage";
import { HomeNewConversationPage } from "./pages/HomePage";
import { parseCompareSearch, parseConversationSearch } from "./search-schemas";

export interface RouterContext {
  queryClient: QueryClient;
  orpc: AppOrpcUtils;
}

function RootLayout() {
  const ctx = rootRoute.useRouteContext();
  const configQuery = useQuery(() => ctx().orpc.config.get.queryOptions());
  const listQuery = useQuery(() => ctx().orpc.conversations.list.queryOptions());
  const [sidebarOpen, setSidebarOpen] = createSignal(false);

  return (
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-left">
          <Toggle
            class="btn-ghost mobile-only"
            aria-label="会話一覧を開く"
            pressed={sidebarOpen()}
            onPressedChange={setSidebarOpen}
          >
            ☰
          </Toggle>
          <Link to="/" class="topbar-brand">
            GitHub-native Generative Agent
          </Link>
          <nav class="topbar-nav" aria-label="メインナビゲーション">
            <Link to="/" class="nav-link" activeProps={{ class: "nav-link is-active" }}>
              新規会話
            </Link>
            <Link
              to="/compare"
              search={{ left: undefined, right: undefined }}
              class="nav-link"
              activeProps={{ class: "nav-link is-active" }}
            >
              プロンプト比較
            </Link>
          </nav>
        </div>
        <div class="topbar-right">
          <Loading fallback={<span class="badge">読み込み中…</span>}>
            <span class="badge">{configQuery.data.centralRepo || "central repo"}</span>
            <Show when={configQuery.data.workersAiEnabled}>
              <span class="badge badge-ok">Workers AI</span>
            </Show>
            <span class="user-email">{configQuery.data.user}</span>
          </Loading>
        </div>
      </header>

      <div class="workspace">
        <aside class={`sidebar ${sidebarOpen() ? "is-open" : ""}`}>
          <div class="sidebar-header">
            <h2>会話一覧</h2>
            <Link to="/" class="btn-primary btn-sm" onClick={() => setSidebarOpen(false)}>
              + 新規
            </Link>
          </div>
          <ul class="conv-list">
            <Loading fallback={<li class="muted-empty">読み込み中…</li>}>
              <Show
                when={listQuery.data.conversations.length > 0}
                fallback={<li class="muted-empty">まだ会話がありません</li>}
              >
                <For each={listQuery.data.conversations}>
                  {(c) => (
                    <li>
                      <Link
                        to="/conversations/$issueNumber"
                        params={{ issueNumber: String(c.issueNumber) }}
                        search={{ tab: "chat", slide: 0 }}
                        class="conv-item"
                        activeProps={{ class: "conv-item is-active" }}
                        onClick={() => setSidebarOpen(false)}
                      >
                        <span class="conv-title">
                          #{c.issueNumber} {c.title}
                        </span>
                        <span class="conv-meta">{new Date(c.updatedAt).toLocaleString()}</span>
                      </Link>
                    </li>
                  )}
                </For>
              </Show>
            </Loading>
          </ul>
        </aside>

        <main class="main-outlet">
          <Loading fallback={<div class="empty-state">読み込み中…</div>}>
            <Outlet />
          </Loading>
        </main>
      </div>
    </div>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(context.orpc.config.get.queryOptions()),
      context.queryClient.ensureQueryData(context.orpc.conversations.list.queryOptions()),
    ]);
  },
  component: RootLayout,
});

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomeNewConversationPage,
});

const conversationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/conversations/$issueNumber",
  validateSearch: parseConversationSearch,
  loader: async ({ context, params }) => {
    const issueNumber = Number.parseInt(params.issueNumber, 10);
    if (Number.isSafeInteger(issueNumber) && issueNumber > 0) {
      await context.queryClient
        .ensureQueryData(context.orpc.conversations.get.queryOptions({ input: { issueNumber } }))
        .catch(() => undefined);
    }
  },
  component: ConversationWorkspacePage,
});

const compareRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/compare",
  validateSearch: parseCompareSearch,
  component: ComparePromptsPage,
});

const routeTree = rootRoute.addChildren([homeRoute, conversationRoute, compareRoute]);

export function createAppRouter(context: RouterContext) {
  return createRouter({
    routeTree,
    context,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
  });
}

declare module "@tanstack/solid-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
