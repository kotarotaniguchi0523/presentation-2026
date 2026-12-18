import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient } from "@tanstack/solid-query";
import { RPC_PREFIX } from "../protocol";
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

export function createBrowserOrpcUtils() {
  // No origin: the page's own, which is also where fetch's default `same-origin` credentials apply.
  const client: RouterClient<AppRouter> = createORPCClient(new RPCLink({ url: RPC_PREFIX }));
  const orpc = createTanstackQueryUtils(client);
  return { client, orpc };
}

export type AppOrpcUtils = ReturnType<typeof createBrowserOrpcUtils>["orpc"];
