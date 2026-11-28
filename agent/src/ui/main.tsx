import "./agent-bridge";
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
}
