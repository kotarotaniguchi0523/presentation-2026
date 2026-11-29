import {
  Link,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
} from "@tanstack/solid-router";
import { useQuery, type QueryClient } from "@tanstack/solid-query";
import { Button } from "@ui-sdk/solid/button";
import { Toast, ToastClose, ToastDescription, ToastRegion, ToastTitle } from "@ui-sdk/solid/toast";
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
          <Button class="topbar-brand" render={(props) => <Link {...props} to="/" />}>
            GitHub-native Generative Agent
          </Button>
          <nav class="topbar-nav" aria-label="メインナビゲーション">
            <Button
              class="nav-link"
              render={(props) => (
                <Link {...props} to="/" activeProps={{ class: "nav-link is-active" }} />
              )}
            >
              新規会話
            </Button>
            <Button
              class="nav-link"
              render={(props) => (
                <Link
                  {...props}
                  to="/compare"
                  search={{ left: undefined, right: undefined }}
                  activeProps={{ class: "nav-link is-active" }}
                />
              )}
            >
              プロンプト比較
            </Button>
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
            <Button
              class="btn-primary btn-sm"
              aria-label="新しい会話を作成"
              onClick={() => setSidebarOpen(false)}
              render={(props) => <Link {...props} to="/" />}
            >
              + 新規
            </Button>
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
                      <Button
                        class="conv-item"
                        onClick={() => setSidebarOpen(false)}
                        render={(props) => (
                          <Link
                            {...props}
                            to="/conversations/$issueNumber"
                            params={{ issueNumber: String(c.issueNumber) }}
                            search={{ tab: "chat", slide: 0 }}
                            activeProps={{ class: "conv-item is-active" }}
                          />
                        )}
                      >
                        <span class="conv-title">
                          #{c.issueNumber} {c.title}
                        </span>
                        <span class="conv-meta">{new Date(c.updatedAt).toLocaleString()}</span>
                      </Button>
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

      <ToastRegion class="ui-toast-region">
        {() => (
          <Toast class="ui-toast">
            <div class="ui-toast-body">
              <ToastTitle class="ui-toast-title" />
              <ToastDescription class="ui-toast-desc" />
            </div>
            <ToastClose class="ui-toast-close" aria-label="通知を閉じる">
              ×
            </ToastClose>
          </Toast>
        )}
      </ToastRegion>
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
