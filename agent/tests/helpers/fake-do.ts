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
 * Stand-in for the `CONVERSATION_SESSION` binding. A DO RPC stub exposes the same methods as the
 * coordinator (as promises), so the coordinator serves as the stub; the Worker awaits each call.
 * `fetch` (the WebSocket upgrade, which Node cannot complete) goes to `onSocket` instead.
 */
export function createFakeDoNamespace(
  onSocket: (request: Request) => Response = () => new Response(null, { status: 204 }),
): WorkerEnv["CONVERSATION_SESSION"] {
  const instances = new Map<string, ConversationCoordinator>();
  return {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get(id: DurableObjectId) {
      const name = id.toString();
      let coord = instances.get(name);
      if (!coord) {
        coord = new ConversationCoordinator({
          storage: { sql: createSqliteStorage() },
          acceptWebSocket() {},
          getWebSockets: () => [],
        });
        instances.set(name, coord);
      }
      const stub = Object.create(coord) as ConversationCoordinator & {
        fetch(input: string, init?: RequestInit): Promise<Response>;
      };
      stub.fetch = async (input, init) => onSocket(new Request(input, init));
      return stub;
    },
  } as unknown as WorkerEnv["CONVERSATION_SESSION"];
}
