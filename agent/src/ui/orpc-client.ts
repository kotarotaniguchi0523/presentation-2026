import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient } from "@tanstack/solid-query";
import type { AppRouter } from "../worker/orpc";

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        gcTime: 5 * 60_000,
        retry: 1,
      },
    },
  });
}

function createBrowserOrpcClient(
  baseUrl = `${window.location.origin}/rpc`,
): RouterClient<AppRouter> {
  const link = new RPCLink({
    url: baseUrl,
    fetch: (request, init) => fetch(request, { ...init, credentials: "same-origin" }),
  });
  return createORPCClient(link);
}

export function createBrowserOrpcUtils(baseUrl?: string) {
  const client = createBrowserOrpcClient(baseUrl);
  const orpc = createTanstackQueryUtils(client);
  return { client, orpc };
}

export type AppOrpcUtils = ReturnType<typeof createBrowserOrpcUtils>["orpc"];
