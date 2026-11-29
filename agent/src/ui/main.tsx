import { QueryClientProvider } from "@tanstack/solid-query";
import { RouterProvider } from "@tanstack/solid-router";
import { render } from "@solidjs/web";
import { createAppQueryClient, createBrowserOrpcUtils } from "./orpc-client";
import { createAppRouter } from "./router";
import "./styles.css";

const rootEl = document.getElementById("root");
if (rootEl) {
  const queryClient = createAppQueryClient();
  const { orpc } = createBrowserOrpcUtils();
  const router = createAppRouter({ queryClient, orpc });

  render(
    () => (
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    ),
    rootEl,
  );

  // The in-page agent only scans the rendered DOM, so it can arrive after first paint.
  const loadAgentBridge = () => void import("./agent-bridge");
  if ("requestIdleCallback" in window) requestIdleCallback(loadAgentBridge);
  else setTimeout(loadAgentBridge, 0);
}
