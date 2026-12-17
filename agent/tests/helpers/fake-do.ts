import { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "../../runner/session-checkpoint";
import {
  SESSION_BYTES_HEADER,
  SESSION_FORMAT,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
  type RunRef,
} from "../../src/protocol";
import {
  ConversationCoordinator,
  RUNNER_ATTEMPT_HEADER,
  RUNNER_REPOSITORY_ID_HEADER,
  RUNNER_RUN_ID_HEADER,
} from "../../src/session/conversation-do";
import type { SqlStorageLike } from "../../src/session/storage";
import type { WorkerEnv } from "../../src/worker/orpc";

/**
 * Real SQLite adapter using Node's built-in `node:sqlite` (`DatabaseSync`),
 * exercising the exact SQL queries used by Cloudflare's SQLite-backed Durable Object.
 */
export function createSqliteStorage(): SqlStorageLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...rawBindings: unknown[]) {
      const stmt = db.prepare(query);
      // A DO binds a BLOB from an ArrayBuffer; node:sqlite wants a typed array.
      const bindings = rawBindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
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

/** A DO's `ctx.storage` over real SQLite, recording the alarms set on it. */
export function createFakeDoStorage() {
  const alarms: number[] = [];
  return { sql: createSqliteStorage(), setAlarm: (at: number) => void alarms.push(at), alarms };
}

/**
 * Stand-in for the `CONVERSATION_SESSION` binding. Like a real DO RPC stub, every method of the
 * coordinator is reached asynchronously. `fetch` goes, as in the real DO, to the session
 * checkpoint for `/session`; anything else (the WebSocket upgrade, which Node cannot complete)
 * goes to `onSocket`.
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
        storage: createFakeDoStorage(),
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
            return async (input: string, init?: RequestInit) => {
              const request = new Request(input, init);
              return new URL(request.url).pathname === "/session"
                ? target.handleSessionRequest(request)
                : onSocket(request);
            };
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

/** The headers the Worker forwards a checkpoint request with, for `run`. */
export function runnerHeaders(run: RunRef): Record<string, string> {
  return {
    [RUNNER_REPOSITORY_ID_HEADER]: run.repositoryId,
    [RUNNER_RUN_ID_HEADER]: String(run.runId),
    [RUNNER_ATTEMPT_HEADER]: String(run.attempt),
  };
}

export { sha256Hex };

/** Upload `data` as `run`'s session checkpoint, as the Worker forwards it to the DO. */
export function putCheckpoint(
  coord: ConversationCoordinator,
  run: RunRef,
  data: Uint8Array = new Uint8Array([1, 2, 3]),
): Promise<Response> {
  return coord.handleSessionRequest(
    new Request("https://do.internal/session", {
      method: "PUT",
      headers: {
        ...runnerHeaders(run),
        [SESSION_FORMAT_HEADER]: SESSION_FORMAT,
        [SESSION_SHA256_HEADER]: sha256Hex(data),
        [SESSION_BYTES_HEADER]: String(data.byteLength),
      },
      body: new Uint8Array(data),
    }),
  );
}
