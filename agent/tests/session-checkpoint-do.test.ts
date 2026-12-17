import { describe, expect, it, vi } from "vite-plus/test";
import {
  MAX_SESSION_CHECKPOINT_BYTES,
  SESSION_BYTES_HEADER,
  SESSION_CHECKPOINT_CHUNK_BYTES,
  SESSION_CHECKPOINT_RETENTION_MS,
  SESSION_FORMAT,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
  type RunRef,
} from "../src/protocol";
import { ConversationCoordinator, type WebSocketLike } from "../src/session/conversation-do";
import { ConversationStore } from "../src/session/storage";
import {
  createFakeDoStorage,
  createSqliteStorage,
  putCheckpoint,
  runnerHeaders,
  sha256Hex,
} from "./helpers/fake-do";

const NOW_SEC = 1_700_000_000;
const RUN: RunRef = { repositoryId: "repo-1", runId: 501, attempt: 1 };
const RUN2: RunRef = { ...RUN, runId: 502 };
const RUN3: RunRef = { ...RUN, runId: 503 };

class Socket implements WebSocketLike {
  sent: string[] = [];
  closed = false;
  private attachment: unknown = null;
  send(message: string) {
    this.sent.push(message);
  }
  close() {
    this.closed = true;
  }
  serializeAttachment(value: unknown) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

/** A conversation whose run RUN is dispatched (and may restore or save its session). */
function setup() {
  const storage = createFakeDoStorage();
  const sockets: Array<{ ws: Socket; tags: string[] }> = [];
  let nowSec = NOW_SEC;
  const coord = new ConversationCoordinator(
    {
      storage,
      acceptWebSocket: (ws, tags = []) => void sockets.push({ ws: ws as Socket, tags }),
      getWebSockets: (tag) =>
        sockets.filter((s) => !s.ws.closed && (!tag || s.tags.includes(tag))).map((s) => s.ws),
    },
    () => nowSec,
  );
  coord.init({
    repositoryId: RUN.repositoryId,
    issueNumber: 3,
    issueUrl: null,
    title: "T",
    targetRepos: [],
  });
  const dispatch = (run: RunRef, messageId: string) => {
    expect(coord.reserveDispatch(messageId).ok).toBe(true);
    expect(
      coord.registerDispatchedRun({
        runRef: run,
        initialPromptMessageId: messageId,
        initialPromptText: "x",
      }).ok,
    ).toBe(true);
  };
  dispatch(RUN, "m-1");
  /** The run reports Pi's exit (it is then finalizing). */
  const complete = (
    run: RunRef,
    {
      finalJsx,
      sessionCheckpoint = "uploaded",
    }: { finalJsx?: string; sessionCheckpoint?: string } = {},
  ) => {
    const runner = new Socket();
    coord.attachSocket(runner, { role: "runner", connectedAt: "", ...run });
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({ type: "runner.complete", ...run, exitCode: 0, sessionCheckpoint, finalJsx }),
    );
  };
  /** The run reports Pi's exit and GitHub reports how the workflow ended. */
  const finish = (run: RunRef, conclusion = "success", finalJsx?: string) => {
    complete(run, { finalJsx });
    coord.reconcileCompletedRun(run.runId, run.attempt, conclusion);
  };
  /** `run` saves `data` and succeeds, so it is the checkpoint; then `next` is dispatched. */
  const adopt = async (run: RunRef, data: Uint8Array, next: RunRef) => {
    expect((await putCheckpoint(coord, run, data)).status).toBe(200);
    finish(run);
    dispatch(next, `m-${next.runId}`);
  };
  return {
    coord,
    storage,
    dispatch,
    complete,
    finish,
    adopt,
    setNow: (sec: number) => void (nowSec = sec),
  };
}

function bytes(length: number, seed = 7): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) % 251;
  return out;
}

function sessionRequest(method: string, run: RunRef, init: RequestInit = {}): Request {
  return new Request("https://do.internal/session", {
    method,
    ...init,
    headers: { ...runnerHeaders(run), ...(init.headers as Record<string, string>) },
  });
}

async function restore(coord: ConversationCoordinator, run: RunRef = RUN) {
  const res = await coord.handleSessionRequest(sessionRequest("GET", run));
  return {
    status: res.status,
    body: new Uint8Array(await res.arrayBuffer()),
    sha256: res.headers.get(SESSION_SHA256_HEADER),
    bytes: res.headers.get(SESSION_BYTES_HEADER),
    type: res.headers.get("Content-Type"),
  };
}

/** A body that sends `chunks` and then, if `fail`, errors instead of ending. */
function streamOf(chunks: Uint8Array[], fail = false): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]!);
      else if (fail) controller.error(new Error("connection reset"));
      else controller.close();
    },
  });
}

function upload(
  coord: ConversationCoordinator,
  run: RunRef,
  body: ReadableStream<Uint8Array> | Uint8Array | null,
  meta: { sha256?: string; bytes?: string; format?: string | null },
) {
  return coord.handleSessionRequest(
    sessionRequest("PUT", run, {
      headers: {
        ...(meta.format === null ? {} : { [SESSION_FORMAT_HEADER]: meta.format ?? SESSION_FORMAT }),
        ...(meta.sha256 === undefined ? {} : { [SESSION_SHA256_HEADER]: meta.sha256 }),
        ...(meta.bytes === undefined ? {} : { [SESSION_BYTES_HEADER]: meta.bytes }),
      },
      body: body instanceof Uint8Array ? new Uint8Array(body) : body,
      duplex: "half",
    } as RequestInit),
  );
}

const chunkRows = (storage: ReturnType<typeof createFakeDoStorage>) =>
  storage.sql
    .exec("SELECT generation, COUNT(*) AS n FROM session_checkpoint_chunks GROUP BY generation")
    .toArray();

/** A body that sends `data` and then waits for `release()` before ending. */
function heldBody(data: Uint8Array) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent) {
        await held;
        controller.close();
        return;
      }
      sent = true;
      controller.enqueue(data);
    },
  });
  return { body, release };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Session checkpoint in the conversation DO", () => {
  it("has nothing to restore before a run saves one", async () => {
    const { coord } = setup();
    expect(await restore(coord)).toMatchObject({ status: 204, body: new Uint8Array() });
  });

  it("holds an upload as the run's pending checkpoint, never serves it, and adopts it once the run succeeds", async () => {
    const { coord, storage, finish, dispatch } = setup();
    const data = bytes(2 * SESSION_CHECKPOINT_CHUNK_BYTES + 5);
    const res = await putCheckpoint(coord, RUN, data);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, generation: 1 });
    const checkpoint = {
      run: RUN,
      generation: 1,
      bytes: data.byteLength,
      sha256: sha256Hex(data),
      savedAt: NOW_SEC * 1000,
      format: SESSION_FORMAT,
    };
    expect(coord.getState()).toMatchObject({ lastCheckpoint: null, pendingCheckpoint: checkpoint });
    expect(storage.alarms).toEqual([NOW_SEC * 1000 + SESSION_CHECKPOINT_RETENTION_MS]);
    expect(SESSION_CHECKPOINT_RETENTION_MS).toBe(90 * 24 * 60 * 60 * 1000);
    // Three rows: two full chunks and the 5-byte rest
    expect(
      storage.sql
        .exec("SELECT idx, length(data) AS n FROM session_checkpoint_chunks ORDER BY idx")
        .toArray(),
    ).toEqual([
      { idx: 0, n: SESSION_CHECKPOINT_CHUNK_BYTES },
      { idx: 1, n: SESSION_CHECKPOINT_CHUNK_BYTES },
      { idx: 2, n: 5 },
    ]);
    // Not served while pending
    expect((await restore(coord)).status).toBe(204);

    finish(RUN);
    expect(coord.getState()).toMatchObject({
      lastCheckpoint: checkpoint,
      pendingCheckpoint: null,
      persistence: { sessionSaved: "saved" },
    });
    dispatch(RUN2, "m-2");
    expect(await restore(coord, RUN2)).toEqual({
      status: 200,
      body: data,
      sha256: sha256Hex(data),
      bytes: String(data.byteLength),
      type: "application/gzip",
    });
  });

  it("joins a body that arrives in odd pieces into whole chunks, with no empty last one", async () => {
    const { coord, storage, finish, dispatch } = setup();
    const data = bytes(SESSION_CHECKPOINT_CHUNK_BYTES * 2);
    const pieces = [
      data.subarray(0, 3),
      data.subarray(3, SESSION_CHECKPOINT_CHUNK_BYTES + 1),
      data.subarray(SESSION_CHECKPOINT_CHUNK_BYTES + 1),
    ];
    const res = await upload(coord, RUN, streamOf(pieces), {
      sha256: sha256Hex(data),
      bytes: String(data.byteLength),
    });
    expect(res.status).toBe(200);
    expect(chunkRows(storage)).toEqual([{ generation: 1, n: 2 }]);
    finish(RUN);
    dispatch(RUN2, "m-2");
    expect((await restore(coord, RUN2)).body).toEqual(data);
  });

  it("keeps serving the previous checkpoint until the run that replaces it succeeds", async () => {
    const { coord, storage, adopt, finish, dispatch } = setup();
    const first = bytes(10, 1);
    await adopt(RUN, first, RUN2);
    expect((await restore(coord, RUN2)).body).toEqual(first);

    const second = bytes(20, 2);
    expect(await (await putCheckpoint(coord, RUN2, second)).json()).toEqual({
      ok: true,
      generation: 2,
    });
    expect(coord.getState()).toMatchObject({
      lastCheckpoint: { run: RUN, generation: 1 },
      pendingCheckpoint: { run: RUN2, generation: 2 },
    });
    expect((await restore(coord, RUN2)).body).toEqual(first);
    expect(chunkRows(storage)).toEqual([
      { generation: 1, n: 1 },
      { generation: 2, n: 1 },
    ]);

    finish(RUN2);
    expect(coord.getState()).toMatchObject({
      lastCheckpoint: { run: RUN2, generation: 2 },
      pendingCheckpoint: null,
    });
    expect(chunkRows(storage)).toEqual([{ generation: 2, n: 1 }]);
    dispatch(RUN3, "m-3");
    expect((await restore(coord, RUN3)).body).toEqual(second);
  });

  describe("a run that does not succeed never replaces the checkpoint", () => {
    async function withPending() {
      const env = setup();
      const first = bytes(10, 1);
      await env.adopt(RUN, first, RUN2);
      expect((await putCheckpoint(env.coord, RUN2, bytes(20, 2))).status).toBe(200);
      const expectPreviousKept = async () => {
        expect(env.coord.getState()).toMatchObject({
          lastCheckpoint: { run: RUN, generation: 1 },
          pendingCheckpoint: null,
          // Its session is older than the deck it left behind: the next run is handed the deck
          deckEditedSinceCheckpoint: true,
        });
        expect(chunkRows(env.storage)).toEqual([{ generation: 1, n: 1 }]);
        env.dispatch(RUN3, "m-3");
        expect((await restore(env.coord, RUN3)).body).toEqual(first);
      };
      return { ...env, expectPreviousKept };
    }

    it.each([
      ["failed (threat detection included: it fails the workflow)", "failure"],
      ["was cancelled on GitHub", "cancelled"],
      ["ended with no conclusion", null],
    ])("when its workflow %s", async (_label, conclusion) => {
      const { coord, complete, expectPreviousKept } = await withPending();
      complete(RUN2);
      expect(coord.getState()!.persistence.sessionSaved).toBe("pending");
      coord.reconcileCompletedRun(RUN2.runId, RUN2.attempt, conclusion);
      expect(coord.getState()!.persistence.sessionSaved).toBe("discarded");
      await expectPreviousKept();
    });

    it("when the user cancels it", async () => {
      const { coord, expectPreviousKept } = await withPending();
      coord.markRunCancelled();
      expect(coord.getState()!.persistence.sessionSaved).toBe("discarded");
      await expectPreviousKept();
    });

    it("and another run's success does not adopt it", async () => {
      const { coord, storage } = await withPending();
      const store = new ConversationStore(storage.sql);
      // A pending upload left over from a run the DO no longer tracks
      store.saveState({ ...store.getState()!, activeRun: RUN3 });
      coord.reconcileCompletedRun(RUN3.runId, RUN3.attempt, "success");
      expect(coord.getState()).toMatchObject({
        lastCheckpoint: { run: RUN },
        pendingCheckpoint: null,
      });
      expect(chunkRows(storage)).toEqual([{ generation: 1, n: 1 }]);
    });
  });

  it("refuses an upload once the run has reported completion or ended", async () => {
    const { coord, complete } = setup();
    complete(RUN);
    expect((await putCheckpoint(coord, RUN)).status).toBe(403);
    coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success");
    expect((await putCheckpoint(coord, RUN)).status).toBe(403);
    expect(coord.getState()).toMatchObject({ lastCheckpoint: null, pendingCheckpoint: null });
  });

  it("lets a run replace its own pending upload, keeping one at most", async () => {
    const { coord, storage, adopt } = setup();
    await adopt(RUN, bytes(10, 1), RUN2);
    expect(await (await putCheckpoint(coord, RUN2, bytes(3))).json()).toMatchObject({
      generation: 2,
    });
    expect(await (await putCheckpoint(coord, RUN2, bytes(4))).json()).toMatchObject({
      generation: 3,
    });
    expect(coord.getState()!.pendingCheckpoint).toMatchObject({ generation: 3, bytes: 4 });
    expect(chunkRows(storage)).toEqual([
      { generation: 1, n: 1 },
      { generation: 3, n: 1 },
    ]);
  });

  it("replaces a stale pending upload of another run", async () => {
    const { coord, storage, adopt } = setup();
    await adopt(RUN, bytes(10, 1), RUN2);
    const store = new ConversationStore(storage.sql);
    store.writeCheckpointChunk(2, 0, bytes(3));
    store.saveState({
      ...store.getState()!,
      pendingCheckpoint: {
        run: RUN3,
        generation: 2,
        bytes: 3,
        sha256: sha256Hex(bytes(3)),
        savedAt: NOW_SEC * 1000,
      },
    });
    expect(await (await putCheckpoint(coord, RUN2, bytes(5))).json()).toMatchObject({
      generation: 3,
    });
    expect(coord.getState()!.pendingCheckpoint).toMatchObject({ run: RUN2, generation: 3 });
    expect(chunkRows(storage)).toEqual([
      { generation: 1, n: 1 },
      { generation: 3, n: 1 },
    ]);
  });

  describe("a partial or bad upload changes nothing", () => {
    async function withSaved() {
      const env = setup();
      const saved = bytes(10, 1);
      await env.adopt(RUN, saved, RUN2);
      const expectUnchanged = async () => {
        expect(env.coord.getState()).toMatchObject({
          lastCheckpoint: { generation: 1, bytes: 10 },
          pendingCheckpoint: null,
        });
        expect((await restore(env.coord, RUN2)).body).toEqual(saved);
        expect(chunkRows(env.storage)).toEqual([{ generation: 1, n: 1 }]);
      };
      return { ...env, expectUnchanged };
    }

    it("when the body is shorter than declared", async () => {
      const { coord, expectUnchanged } = await withSaved();
      const data = bytes(SESSION_CHECKPOINT_CHUNK_BYTES + 1);
      const res = await upload(coord, RUN2, data, {
        sha256: sha256Hex(data),
        bytes: String(data.byteLength + 1),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "checkpoint_size_mismatch" });
      await expectUnchanged();
    });

    it("when the body is longer than declared, stopping as soon as it is", async () => {
      const { coord, expectUnchanged } = await withSaved();
      let pulled = 0;
      let cancelled = false;
      const endless = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(bytes(4));
        },
        // The sender is told to stop before the DO answers
        async cancel() {
          await tick();
          cancelled = true;
        },
      });
      const res = await upload(coord, RUN2, endless, { sha256: "a".repeat(64), bytes: "6" });
      expect(cancelled).toBe(true);
      expect(await res.json()).toEqual({ error: "checkpoint_size_mismatch" });
      expect(pulled).toBeLessThan(5);
      await expectUnchanged();
    });

    it("when the connection drops mid-way", async () => {
      const { coord, expectUnchanged } = await withSaved();
      const data = bytes(SESSION_CHECKPOINT_CHUNK_BYTES + 1);
      const res = await upload(coord, RUN2, streamOf([data], true), {
        sha256: sha256Hex(data),
        bytes: String(data.byteLength * 2),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "checkpoint_upload_failed" });
      await expectUnchanged();
    });

    it("when the run is cancelled while the body streams in", async () => {
      const { coord, storage } = await withSaved();
      const data = bytes(8);
      const { body, release } = heldBody(data);
      const pending = upload(coord, RUN2, body, {
        sha256: sha256Hex(data),
        bytes: String(data.byteLength),
      });
      await tick();
      coord.markRunCancelled(RUN2.runId);
      release();
      const res = await pending;
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "runner_not_authorized_for_conversation" });
      expect(coord.getState()).toMatchObject({
        lastCheckpoint: { generation: 1, bytes: 10 },
        pendingCheckpoint: null,
      });
      expect(chunkRows(storage)).toEqual([{ generation: 1, n: 1 }]);
    });

    it("and an upload the DO never finished is cleared by the next one", async () => {
      const { coord, storage } = await withSaved();
      // As left behind by a DO evicted mid-upload
      new ConversationStore(storage.sql).writeCheckpointChunk(2, 0, bytes(3));
      expect(await (await putCheckpoint(coord, RUN2, bytes(7))).json()).toEqual({
        ok: true,
        generation: 2,
      });
      expect(chunkRows(storage)).toEqual([
        { generation: 1, n: 1 },
        { generation: 2, n: 1 },
      ]);
      expect(coord.getState()!.pendingCheckpoint).toMatchObject({ generation: 2, bytes: 7 });
    });
  });

  it("refuses a checkpoint over the size limit before reading it, and takes one exactly at it", async () => {
    const { coord } = setup();
    expect(MAX_SESSION_CHECKPOINT_BYTES).toBe(8 * 1024 * 1024);
    const request = sessionRequest("PUT", RUN, {
      headers: {
        [SESSION_SHA256_HEADER]: "a".repeat(64),
        [SESSION_BYTES_HEADER]: String(MAX_SESSION_CHECKPOINT_BYTES + 1),
      },
      body: bytes(16),
    });
    const res = await coord.handleSessionRequest(request);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "session_checkpoint_too_large" });
    expect(request.bodyUsed).toBe(false);

    const largest = bytes(MAX_SESSION_CHECKPOINT_BYTES);
    expect((await putCheckpoint(coord, RUN, largest)).status).toBe(200);
    expect(coord.getState()!.pendingCheckpoint?.bytes).toBe(MAX_SESSION_CHECKPOINT_BYTES);
  });

  it.each([
    ["no SHA-256", { bytes: "3" }],
    ["a SHA-256 that is not 64 hex digits", { sha256: "A".repeat(64), bytes: "3" }],
    ["a SHA-256 with text before it", { sha256: `x${"a".repeat(64)}`, bytes: "3" }],
    ["a SHA-256 with text after it", { sha256: `${"a".repeat(64)}x`, bytes: "3" }],
    ["no size", { sha256: "a".repeat(64) }],
    ["a size of zero", { sha256: "a".repeat(64), bytes: "0" }],
    ["a fractional size", { sha256: "a".repeat(64), bytes: "2.5" }],
  ])("refuses an upload with %s", async (_label, meta) => {
    const { coord } = setup();
    const res = await upload(coord, RUN, bytes(3), meta);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_checkpoint_upload" });
    expect(coord.getState()!.pendingCheckpoint).toBeNull();
  });

  it("keeps only a session in the format the runner resumes", async () => {
    const { coord } = setup();
    for (const format of [null, "claude-session-v1", "pi-session-v2"]) {
      const res = await upload(coord, RUN, bytes(3), {
        sha256: sha256Hex(bytes(3)),
        bytes: "3",
        format,
      });
      expect(res.status, String(format)).toBe(400);
      expect(await res.json()).toEqual({ error: "unsupported_checkpoint_format" });
    }
    expect(coord.getState()!.pendingCheckpoint).toBeNull();
  });

  it("never serves a Claude Code session saved before the move to Pi", async () => {
    const { coord, storage, adopt } = setup();
    await adopt(RUN, bytes(9), RUN2);
    expect((await restore(coord, RUN2)).status).toBe(200);
    // The same checkpoint as the Claude Code runner stored it: no format
    const row = storage.sql.exec("SELECT state_json FROM session_meta WHERE id = 1").toArray()[0]!;
    const stored = JSON.parse(String(row.state_json));
    delete stored.lastCheckpoint.format;
    storage.sql.exec("UPDATE session_meta SET state_json = ? WHERE id = 1", JSON.stringify(stored));
    expect(coord.getState()!.lastCheckpoint).toMatchObject({ generation: 1 });
    expect(coord.getState()!.lastCheckpoint).not.toHaveProperty("format");
    expect((await restore(coord, RUN2)).status).toBe(204);
    // The next session the run saves replaces it
    expect((await putCheckpoint(coord, RUN2, bytes(4))).status).toBe(200);
  });

  it("takes a checkpoint of a single byte", async () => {
    const { coord } = setup();
    expect((await putCheckpoint(coord, RUN, bytes(1))).status).toBe(200);
    expect(coord.getState()!.pendingCheckpoint?.bytes).toBe(1);
  });

  it("takes uploads again after one fails before reading its body", async () => {
    const { coord } = setup();
    const spy = vi
      .spyOn(ConversationStore.prototype, "deleteCheckpointChunksExcept")
      .mockImplementationOnce(() => {
        throw new Error("storage full");
      });
    try {
      expect((await putCheckpoint(coord, RUN)).status).toBe(400);
      expect((await putCheckpoint(coord, RUN)).status).toBe(200);
      expect(coord.getState()!.pendingCheckpoint?.generation).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses an upload with no body", async () => {
    const { coord } = setup();
    const res = await upload(coord, RUN, null, { sha256: "a".repeat(64), bytes: "3" });
    expect(await res.json()).toEqual({ error: "invalid_checkpoint_upload" });
  });

  it("answers only the active run", async () => {
    const { coord } = setup();
    for (const run of [
      { ...RUN, runId: 999 },
      { ...RUN, attempt: 2 },
      { ...RUN, repositoryId: "other" },
    ]) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const res = await coord.handleSessionRequest(sessionRequest(method, run));
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "runner_not_authorized_for_conversation" });
      }
    }
    // A request without the Worker's run headers matches no run
    const bare = await coord.handleSessionRequest(
      new Request("https://do.internal/session", { method: "GET" }),
    );
    expect(bare.status).toBe(403);
  });

  it("refuses a second upload, or a drop, while one is still streaming in", async () => {
    const { coord } = setup();
    const data = bytes(4);
    const { body, release } = heldBody(data);
    const first = upload(coord, RUN, body, { sha256: sha256Hex(data), bytes: "4" });
    await tick();
    const second = await putCheckpoint(coord, RUN, bytes(4));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "checkpoint_upload_in_progress" });
    const drop = await coord.handleSessionRequest(sessionRequest("DELETE", RUN));
    expect(drop.status).toBe(409);
    expect(await drop.json()).toEqual({ error: "checkpoint_upload_in_progress" });
    release();
    expect((await first).status).toBe(200);
    // And the next upload is accepted again
    expect((await putCheckpoint(coord, RUN, bytes(5))).status).toBe(200);
  });

  it("drops the checkpoint and any pending one when the runner finds the session will never fit", async () => {
    const { coord, storage, adopt } = setup();
    await adopt(RUN, bytes(10), RUN2);
    expect((await putCheckpoint(coord, RUN2)).status).toBe(200);
    const res = await coord.handleSessionRequest(sessionRequest("DELETE", RUN2));
    expect(res.status).toBe(204);
    expect(coord.getState()).toMatchObject({ lastCheckpoint: null, pendingCheckpoint: null });
    expect(chunkRows(storage)).toEqual([]);
    expect((await restore(coord, RUN2)).status).toBe(204);
  });

  it("answers anything but GET, PUT and DELETE with 405", async () => {
    const { coord } = setup();
    const res = await coord.handleSessionRequest(sessionRequest("POST", RUN));
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ error: "method_not_allowed" });
  });

  it("counts quick edits as seen only once the run that saved its session succeeds", async () => {
    const { coord, storage, finish } = setup();
    const store = new ConversationStore(storage.sql);
    store.saveState({ ...store.getState()!, deckEditedSinceCheckpoint: true });
    expect((await putCheckpoint(coord, RUN)).status).toBe(200);
    expect(coord.getState()!.deckEditedSinceCheckpoint).toBe(true);
    finish(RUN);
    expect(coord.getState()!.deckEditedSinceCheckpoint).toBe(false);
  });

  it("tells browsers about the pending upload and its adoption", async () => {
    const { coord, finish } = setup();
    const browser = new Socket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    const lastState = () =>
      browser.sent
        .map(
          (m) =>
            JSON.parse(m) as {
              type: string;
              state?: { lastCheckpoint: unknown; pendingCheckpoint: unknown };
            },
        )
        .filter((m) => m.type === "state")
        .at(-1)?.state;
    expect((await putCheckpoint(coord, RUN)).status).toBe(200);
    expect(lastState()).toMatchObject({ lastCheckpoint: null, pendingCheckpoint: { run: RUN } });
    finish(RUN);
    expect(lastState()).toMatchObject({ lastCheckpoint: { run: RUN }, pendingCheckpoint: null });
  });

  describe("what the run's completion report records of its session", () => {
    it("pending once its upload landed, saved once the run succeeded", async () => {
      const { coord, complete } = setup();
      expect((await putCheckpoint(coord, RUN)).status).toBe(200);
      complete(RUN);
      expect(coord.getState()!.persistence.sessionSaved).toBe("pending");
      coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success");
      expect(coord.getState()!.persistence.sessionSaved).toBe("saved");
    });

    it("failed when the relay says it uploaded but nothing landed", () => {
      const { coord, complete } = setup();
      complete(RUN);
      expect(coord.getState()!.persistence.sessionSaved).toBe("failed");
      coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "failure");
      // Nothing was uploaded, so nothing was discarded
      expect(coord.getState()!.persistence.sessionSaved).toBe("failed");
    });

    it.each(["failed", "none"])("%s when the relay says so", (reported) => {
      const { coord, complete } = setup();
      complete(RUN, { sessionCheckpoint: reported });
      expect(coord.getState()!.persistence.sessionSaved).toBe(reported);
    });

    it("failed when the run's upload is not the one pending", async () => {
      const { coord, storage, complete } = setup();
      expect((await putCheckpoint(coord, RUN)).status).toBe(200);
      const store = new ConversationStore(storage.sql);
      const state = store.getState()!;
      store.saveState({
        ...state,
        pendingCheckpoint: { ...state.pendingCheckpoint!, run: { ...RUN, attempt: 2 } },
      });
      complete(RUN);
      expect(coord.getState()!.persistence.sessionSaved).toBe("failed");
    });
  });

  describe("a run that ends without saving its session", () => {
    async function savedThenNextRun() {
      const env = setup();
      await env.adopt(RUN, bytes(3), RUN2);
      expect(env.coord.getState()).toMatchObject({ deckEditedSinceCheckpoint: false });
      return env;
    }

    it.each(["success", "failure", "cancelled"])(
      "leaves the deck ahead of the checkpoint (conclusion %s), so the next run is handed it",
      async (conclusion) => {
        const { coord, finish } = await savedThenNextRun();
        finish(RUN2, conclusion);
        expect(coord.getState()).toMatchObject({
          lastCheckpoint: { run: RUN },
          deckEditedSinceCheckpoint: true,
        });
      },
    );

    it("does so when it is cancelled too", async () => {
      const { coord } = await savedThenNextRun();
      coord.markRunCancelled();
      expect(coord.getState()).toMatchObject({ deckEditedSinceCheckpoint: true });
    });

    it("and without any checkpoint there is nothing to mark", () => {
      const { coord, finish } = setup();
      finish(RUN);
      expect(coord.getState()!.deckEditedSinceCheckpoint).toBeUndefined();
      const { coord: other } = setup();
      expect(other.reserveDispatch("m-x")).toEqual({ ok: false, error: "run_already_active" });
      other.markRunCancelled();
      expect(other.getState()!.deckEditedSinceCheckpoint).toBeUndefined();
    });

    it("keeps an earlier quick edit marked when cancelling a claim with no run", () => {
      const { coord, storage } = setup();
      coord.markRunCancelled();
      const store = new ConversationStore(storage.sql);
      store.saveState({ ...store.getState()!, deckEditedSinceCheckpoint: true });
      expect(coord.reserveDispatch("m-2").ok).toBe(true);
      coord.markRunCancelled();
      expect(coord.getState()!.deckEditedSinceCheckpoint).toBe(true);
    });
  });

  it("remembers the last run that wrote a deck, for its Actions artifact", () => {
    const { coord, dispatch, finish } = setup();
    finish(RUN, "success", "<Deck />");
    expect(coord.getState()!.lastDeckRun).toEqual(RUN);
    // A run that wrote nothing (or only whitespace) staged no slides.jsx
    dispatch(RUN2, "m-2");
    finish(RUN2, "failure", "  \n");
    expect(coord.getState()!.lastDeckRun).toEqual(RUN);
    dispatch(RUN3, "m-3");
    finish(RUN3, "failure");
    expect(coord.getState()!.lastDeckRun).toEqual(RUN);
  });

  describe("expiry", () => {
    const HOUR = 60 * 60 * 1000;

    it("deletes the checkpoint once its retention has passed, and not a moment before", async () => {
      const { coord, storage, setNow, finish } = setup();
      expect((await putCheckpoint(coord, RUN)).status).toBe(200);
      finish(RUN);
      const due = NOW_SEC * 1000 + SESSION_CHECKPOINT_RETENTION_MS;
      expect(storage.alarms).toEqual([due, due]);

      // An early wake-up sets the alarm again
      setNow(due / 1000 - 1);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.lastCheckpoint).not.toBeNull();
      expect(storage.alarms).toEqual([due, due, due]);

      setNow(due / 1000);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.lastCheckpoint).toBeNull();
      expect(chunkRows(storage)).toEqual([]);
      expect(storage.alarms).toHaveLength(3);
    });

    it("wakes for whichever of the checkpoint and the pending upload expires first", async () => {
      const { coord, storage, adopt, setNow } = setup();
      await adopt(RUN, bytes(3), RUN2);
      setNow(NOW_SEC + 100);
      expect((await putCheckpoint(coord, RUN2)).status).toBe(200);
      expect(storage.alarms.at(-1)).toBe(NOW_SEC * 1000 + SESSION_CHECKPOINT_RETENTION_MS);
    });

    it("keeps an expired checkpoint for a run already dispatched to restore it", async () => {
      const { coord, storage, setNow, adopt } = setup();
      await adopt(RUN, bytes(3), RUN2);
      const due = NOW_SEC + SESSION_CHECKPOINT_RETENTION_MS / 1000;
      setNow(due);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.lastCheckpoint).not.toBeNull();
      expect(storage.alarms.at(-1)).toBe(due * 1000 + HOUR);
      expect((await restore(coord, RUN2)).status).toBe(200);
    });

    it("discards a pending upload that outlived the retention period, even while its run lasts", async () => {
      const { coord, storage, adopt, setNow } = setup();
      await adopt(RUN, bytes(3), RUN2);
      setNow(NOW_SEC + 10);
      expect((await putCheckpoint(coord, RUN2, bytes(4))).status).toBe(200);
      const due = NOW_SEC + 10 + SESSION_CHECKPOINT_RETENTION_MS / 1000;
      setNow(due - 1);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.pendingCheckpoint).not.toBeNull();
      expect(chunkRows(storage)).toEqual([
        { generation: 1, n: 1 },
        { generation: 2, n: 1 },
      ]);
      setNow(due);
      coord.expireSessionCheckpoint();
      expect(coord.getState()).toMatchObject({
        lastCheckpoint: { run: RUN },
        pendingCheckpoint: null,
      });
      expect(chunkRows(storage)).toEqual([{ generation: 1, n: 1 }]);
      // Its run still holds the conversation: look again in an hour
      expect(storage.alarms.at(-1)).toBe(due * 1000 + HOUR);
    });

    it("discards a pending upload whose run is over without being adopted", async () => {
      const { coord, storage, adopt } = setup();
      await adopt(RUN, bytes(3), RUN2);
      expect((await putCheckpoint(coord, RUN2, bytes(4))).status).toBe(200);
      const store = new ConversationStore(storage.sql);
      // As if the run's end were never settled through the DO
      store.saveState({ ...store.getState()!, activeRun: null, status: "idle" });
      coord.expireSessionCheckpoint();
      expect(coord.getState()).toMatchObject({
        lastCheckpoint: { run: RUN },
        pendingCheckpoint: null,
      });
      expect(chunkRows(storage)).toEqual([{ generation: 1, n: 1 }]);
      expect(storage.alarms.at(-1)).toBe(NOW_SEC * 1000 + SESSION_CHECKPOINT_RETENTION_MS);
    });

    it("does nothing without a checkpoint, or before the conversation exists", () => {
      const { coord, storage } = setup();
      coord.expireSessionCheckpoint();
      expect(storage.alarms).toEqual([]);
      const empty = new ConversationCoordinator({
        storage: createFakeDoStorage(),
        acceptWebSocket() {},
        getWebSockets: () => [],
      });
      expect(() => empty.expireSessionCheckpoint()).not.toThrow();
    });

    it("leaves everything alone while an upload streams in and looks again an hour later", async () => {
      const { coord, storage, adopt, setNow } = setup();
      await adopt(RUN, bytes(3), RUN2);
      // Its first chunk is already stored when the alarm fires
      const data = bytes(SESSION_CHECKPOINT_CHUNK_BYTES + 1);
      const { body, release } = heldBody(data);
      const pending = upload(coord, RUN2, body, {
        sha256: sha256Hex(data),
        bytes: String(data.byteLength),
      });
      await tick();
      const later = NOW_SEC + SESSION_CHECKPOINT_RETENTION_MS / 1000;
      setNow(later);
      coord.expireSessionCheckpoint();
      expect(storage.alarms.at(-1)).toBe(later * 1000 + HOUR);
      release();
      expect((await pending).status).toBe(200);
      expect(coord.getState()!.pendingCheckpoint).toMatchObject({ bytes: data.byteLength });
      expect(chunkRows(storage)).toEqual([
        { generation: 1, n: 1 },
        { generation: 2, n: 2 },
      ]);
    });
  });
});
describe("ConversationStore: states stored before checkpoints moved into the DO", () => {
  it("reads an artifact-era checkpoint as no checkpoint at all", () => {
    const sql = createSqliteStorage();
    const store = new ConversationStore(sql);
    const state = store.initConversation({
      repositoryId: "1",
      issueNumber: 2,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    const { lastCheckpoint: _, pendingCheckpoint: ___, lastDeckRun: __, ...legacy } = state;
    const run = { repositoryId: "1", runId: 9, attempt: 1 };
    sql.exec(
      "UPDATE session_meta SET state_json = ? WHERE id = 1",
      JSON.stringify({ ...legacy, lastCheckpointRun: run }),
    );
    // That run's Actions artifact still holds the deck
    expect(store.getState()).toEqual({
      ...state,
      lastCheckpoint: null,
      pendingCheckpoint: null,
      lastDeckRun: run,
    });
    expect(store.getState()).not.toHaveProperty("lastCheckpointRun");
    sql.exec("UPDATE session_meta SET state_json = ? WHERE id = 1", JSON.stringify(legacy));
    expect(store.getState()).toEqual({
      ...state,
      lastCheckpoint: null,
      pendingCheckpoint: null,
      lastDeckRun: null,
    });
  });
});
