import { DatabaseSync } from "node:sqlite";
import { ConversationCoordinator } from "../../src/session/conversation-do";
import type { SqlStorageLike } from "../../src/session/storage";
import type { WorkerEnv } from "../../src/worker/orpc";

/**
 * Real SQLite adapter using Node's built-in `node:sqlite` (`DatabaseSync`),
 * exercising the exact SQL queries used by Cloudflare's SQLite-backed Durable Object.
 */
export function createSqliteStorage(): SqlStorageLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return {
          toArray: () => rows,
          one: () => {
            if (!rows[0]) throw new Error("Expected 1 row");
            return rows[0];
          },
        };
      }
      stmt.run(...(bindings as never[]));
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Non-SELECT statement");
        },
      };
    },
  };
}

/**
 * Stand-in for the `CONVERSATION_SESSION` binding. Like a real DO RPC stub, every method of the
 * coordinator is reached asynchronously. `fetch` (the WebSocket upgrade, which Node cannot
 * complete) goes to `onSocket`.
 */
export function createFakeDoNamespace(
  onSocket: (request: Request) => Response = () => new Response(null, { status: 204 }),
): {
  namespace: WorkerEnv["CONVERSATION_SESSION"];
  coordinator(name: string): ConversationCoordinator;
} {
  const instances = new Map<string, ConversationCoordinator>();
  const coordinator = (name: string) => {
    let coord = instances.get(name);
    if (!coord) {
      coord = new ConversationCoordinator({
        storage: { sql: createSqliteStorage() },
        acceptWebSocket() {},
        getWebSockets: () => [],
      });
      instances.set(name, coord);
    }
    return coord;
  };
  const namespace = {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get(id: DurableObjectId) {
      const target = coordinator(id.toString());
      return new Proxy(target, {
        get(_, prop) {
          if (prop === "fetch") {
            return async (input: string, init?: RequestInit) => onSocket(new Request(input, init));
          }
          const value: unknown = Reflect.get(target, prop);
          // Delivered on a later task, as a real RPC is: work the Worker forgets to await has
          // not happened yet when its response goes out.
          return typeof value === "function"
            ? async (...args: unknown[]) => {
                await new Promise((resolve) => setTimeout(resolve, 0));
                return value.apply(target, args);
              }
            : value;
        },
      });
    },
  } as unknown as WorkerEnv["CONVERSATION_SESSION"];
  return { namespace, coordinator };
}
