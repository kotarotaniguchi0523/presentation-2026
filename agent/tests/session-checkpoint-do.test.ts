import { describe, expect, it, vi } from "vite-plus/test";
import {
  MAX_SESSION_CHECKPOINT_BYTES,
  SESSION_BYTES_HEADER,
  SESSION_CHECKPOINT_CHUNK_BYTES,
  SESSION_CHECKPOINT_RETENTION_MS,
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
  const sockets: Socket[] = [];
  let nowSec = NOW_SEC;
  const coord = new ConversationCoordinator(
    {
      storage,
      acceptWebSocket: (ws) => void sockets.push(ws as Socket),
      getWebSockets: () => sockets.filter((s) => !s.closed),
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
  /** The run reports Claude's exit (it is then finalizing) and GitHub reports it done. */
  const finish = (run: RunRef, conclusion = "success", finalJsx?: string) => {
    const runner = new Socket();
    coord.attachSocket(runner, { role: "runner", connectedAt: "", ...run });
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.complete",
        ...run,
        exitCode: 0,
        sessionSaved: true,
        finalJsx,
      }),
    );
    coord.reconcileCompletedRun(run.runId, run.attempt, conclusion);
  };
  return {
    coord,
    storage,
    dispatch,
    finish,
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
  meta: { sha256?: string; bytes?: string },
) {
  return coord.handleSessionRequest(
    sessionRequest("PUT", run, {
      headers: {
        ...(meta.sha256 === undefined ? {} : { [SESSION_SHA256_HEADER]: meta.sha256 }),
        ...(meta.bytes === undefined ? {} : { [SESSION_BYTES_HEADER]: meta.bytes }),
      },
      body: body instanceof Uint8Array ? new Uint8Array(body) : body,
      duplex: "half",
    } as RequestInit),
  );
}

describe("Session checkpoint in the conversation DO", () => {
  it("has nothing to restore before a run saves one", async () => {
    const { coord } = setup();
    expect(await restore(coord)).toMatchObject({ status: 204, body: new Uint8Array() });
  });

  it("stores an upload in chunks, serves it back whole and expires it 90 days later", async () => {
    const { coord, storage } = setup();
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
    };
    expect(coord.getState()!.lastCheckpoint).toEqual(checkpoint);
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
    expect(await restore(coord)).toEqual({
      status: 200,
      body: data,
      sha256: sha256Hex(data),
      bytes: String(data.byteLength),
      type: "application/gzip",
    });
  });

  it("joins a body that arrives in odd pieces into whole chunks, with no empty last one", async () => {
    const { coord, storage } = setup();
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
    expect(
      storage.sql.exec("SELECT COUNT(*) AS n FROM session_checkpoint_chunks").toArray(),
    ).toEqual([{ n: 2 }]);
    expect((await restore(coord)).body).toEqual(data);
  });

  it("replaces the previous generation only once the new one has fully landed", async () => {
    const { coord, storage, dispatch, finish } = setup();
    const first = bytes(10, 1);
    expect((await putCheckpoint(coord, RUN, first)).status).toBe(200);
    finish(RUN);
    const run2 = { ...RUN, runId: 502 };
    dispatch(run2, "m-2");
    expect((await restore(coord, run2)).body).toEqual(first);

    const second = bytes(20, 2);
    expect(await (await putCheckpoint(coord, run2, second)).json()).toEqual({
      ok: true,
      generation: 2,
    });
    expect(coord.getState()!.lastCheckpoint).toMatchObject({ run: run2, generation: 2 });
    expect((await restore(coord, run2)).body).toEqual(second);
    expect(
      storage.sql.exec("SELECT DISTINCT generation FROM session_checkpoint_chunks").toArray(),
    ).toEqual([{ generation: 2 }]);
  });

  describe("a partial or bad upload never replaces the previous generation", () => {
    async function withSaved() {
      const env = setup();
      const saved = bytes(10, 1);
      expect((await putCheckpoint(env.coord, RUN, saved)).status).toBe(200);
      const chunkRows = () =>
        env.storage.sql
          .exec(
            "SELECT generation, COUNT(*) AS n FROM session_checkpoint_chunks GROUP BY generation",
          )
          .toArray();
      const expectUnchanged = async () => {
        expect(env.coord.getState()!.lastCheckpoint).toMatchObject({ generation: 1, bytes: 10 });
        expect((await restore(env.coord)).body).toEqual(saved);
        expect(chunkRows()).toEqual([{ generation: 1, n: 1 }]);
      };
      return { ...env, expectUnchanged };
    }

    it("when the body is shorter than declared", async () => {
      const { coord, expectUnchanged } = await withSaved();
      const data = bytes(SESSION_CHECKPOINT_CHUNK_BYTES + 1);
      const res = await upload(coord, RUN, data, {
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
          await new Promise((resolve) => setTimeout(resolve, 0));
          cancelled = true;
        },
      });
      const res = await upload(coord, RUN, endless, { sha256: "a".repeat(64), bytes: "6" });
      expect(cancelled).toBe(true);
      expect(await res.json()).toEqual({ error: "checkpoint_size_mismatch" });
      expect(pulled).toBeLessThan(5);
      await expectUnchanged();
    });

    it("when the connection drops mid-way", async () => {
      const { coord, expectUnchanged } = await withSaved();
      const data = bytes(SESSION_CHECKPOINT_CHUNK_BYTES + 1);
      const res = await upload(coord, RUN, streamOf([data], true), {
        sha256: sha256Hex(data),
        bytes: String(data.byteLength * 2),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "checkpoint_upload_failed" });
      await expectUnchanged();
    });

    it("when the run is cancelled while the body streams in", async () => {
      const { coord } = await withSaved();
      const data = bytes(8);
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
      const pending = upload(coord, RUN, body, {
        sha256: sha256Hex(data),
        bytes: String(data.byteLength),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      coord.markRunCancelled(RUN.runId);
      release();
      const res = await pending;
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "runner_not_authorized_for_conversation" });
      expect(coord.getState()!.lastCheckpoint).toMatchObject({ generation: 1, bytes: 10 });
    });

    it("and an upload the DO never finished is cleared by the next one", async () => {
      const { coord, storage } = await withSaved();
      // As left behind by a DO evicted mid-upload
      new ConversationStore(storage.sql).writeCheckpointChunk(2, 0, bytes(3));
      const next = bytes(7);
      expect(await (await putCheckpoint(coord, RUN, next)).json()).toEqual({
        ok: true,
        generation: 2,
      });
      expect((await restore(coord)).body).toEqual(next);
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
    expect(coord.getState()!.lastCheckpoint?.bytes).toBe(MAX_SESSION_CHECKPOINT_BYTES);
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
    expect(coord.getState()!.lastCheckpoint).toBeNull();
  });

  it("takes a checkpoint of a single byte", async () => {
    const { coord } = setup();
    expect((await putCheckpoint(coord, RUN, bytes(1))).status).toBe(200);
    expect(coord.getState()!.lastCheckpoint?.bytes).toBe(1);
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
      expect(coord.getState()!.lastCheckpoint?.generation).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses an upload with no body", async () => {
    const { coord } = setup();
    const res = await upload(coord, RUN, null, { sha256: "a".repeat(64), bytes: "3" });
    expect(await res.json()).toEqual({ error: "invalid_checkpoint_upload" });
  });

  it("answers only the active run, and not once it is finalizing", async () => {
    const { coord, finish } = setup();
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

    finish(RUN);
    expect((await putCheckpoint(coord, RUN)).status).toBe(403);
    expect(coord.getState()!.lastCheckpoint).toBeNull();
  });

  it("refuses a second upload, or a drop, while one is still streaming in", async () => {
    const { coord } = setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const data = bytes(4);
    let sent = false;
    const slow = new ReadableStream<Uint8Array>({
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
    const first = upload(coord, RUN, slow, { sha256: sha256Hex(data), bytes: "4" });
    await new Promise((resolve) => setTimeout(resolve, 0));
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

  it("drops the checkpoint when the runner refuses to keep the session", async () => {
    const { coord, storage } = setup();
    expect((await putCheckpoint(coord, RUN)).status).toBe(200);
    const res = await coord.handleSessionRequest(sessionRequest("DELETE", RUN));
    expect(res.status).toBe(204);
    expect(coord.getState()!.lastCheckpoint).toBeNull();
    expect(
      storage.sql.exec("SELECT COUNT(*) AS n FROM session_checkpoint_chunks").toArray(),
    ).toEqual([{ n: 0 }]);
    expect((await restore(coord)).status).toBe(204);
  });

  it("answers anything but GET, PUT and DELETE with 405", async () => {
    const { coord } = setup();
    const res = await coord.handleSessionRequest(sessionRequest("POST", RUN));
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ error: "method_not_allowed" });
  });

  it("counts quick edits as seen by a run that saves its session", async () => {
    const { coord, storage } = setup();
    const store = new ConversationStore(storage.sql);
    store.saveState({ ...store.getState()!, deckEditedSinceCheckpoint: true });
    expect((await putCheckpoint(coord, RUN)).status).toBe(200);
    expect(coord.getState()!.deckEditedSinceCheckpoint).toBe(false);
  });

  it("tells browsers about the new checkpoint", async () => {
    const { coord } = setup();
    const browser = new Socket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    browser.sent.length = 0;
    expect((await putCheckpoint(coord, RUN)).status).toBe(200);
    const states = browser.sent
      .map((m) => JSON.parse(m) as { type: string; state?: { lastCheckpoint: unknown } })
      .filter((m) => m.type === "state");
    expect(states.at(-1)?.state?.lastCheckpoint).toMatchObject({ run: RUN });
  });

  describe("a run that ends without saving its session", () => {
    async function savedThenNextRun() {
      const env = setup();
      expect((await putCheckpoint(env.coord, RUN)).status).toBe(200);
      env.finish(RUN);
      expect(env.coord.getState()).toMatchObject({ deckEditedSinceCheckpoint: false });
      const run2 = { ...RUN, runId: 502 };
      env.dispatch(run2, "m-2");
      return { ...env, run2 };
    }

    it.each(["success", "failure", "cancelled"])(
      "leaves the deck ahead of the checkpoint (conclusion %s), so the next run is handed it",
      async (conclusion) => {
        const { coord, finish, run2 } = await savedThenNextRun();
        finish(run2, conclusion);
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

    it("but a run that saved one leaves it current, whatever its workflow's conclusion", async () => {
      const { coord, finish, run2 } = await savedThenNextRun();
      expect((await putCheckpoint(coord, run2)).status).toBe(200);
      finish(run2, "failure");
      expect(coord.getState()).toMatchObject({
        lastCheckpoint: { run: run2 },
        deckEditedSinceCheckpoint: false,
      });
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
    const run2 = { ...RUN, runId: 502 };
    dispatch(run2, "m-2");
    finish(run2, "failure", "  \n");
    expect(coord.getState()!.lastDeckRun).toEqual(RUN);
    const run3 = { ...RUN, runId: 503 };
    dispatch(run3, "m-3");
    finish(run3, "failure");
    expect(coord.getState()!.lastDeckRun).toEqual(RUN);
  });

  describe("expiry", () => {
    it("deletes the checkpoint once its retention has passed, and not a moment before", async () => {
      const { coord, storage, setNow, finish } = setup();
      expect((await putCheckpoint(coord, RUN)).status).toBe(200);
      finish(RUN);
      const due = NOW_SEC * 1000 + SESSION_CHECKPOINT_RETENTION_MS;

      // An early wake-up (the alarm was set for a checkpoint replaced since) sets it again
      setNow(due / 1000 - 1);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.lastCheckpoint).not.toBeNull();
      expect(storage.alarms).toEqual([due, due]);

      setNow(due / 1000);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.lastCheckpoint).toBeNull();
      expect(
        storage.sql.exec("SELECT COUNT(*) AS n FROM session_checkpoint_chunks").toArray(),
      ).toEqual([{ n: 0 }]);
      expect(storage.alarms).toHaveLength(2);
    });

    it("keeps an expired checkpoint for a run already dispatched to restore it", async () => {
      const { coord, storage, setNow, finish, dispatch } = setup();
      expect((await putCheckpoint(coord, RUN)).status).toBe(200);
      finish(RUN);
      const run2 = { ...RUN, runId: 502 };
      dispatch(run2, "m-2");
      const due = NOW_SEC + SESSION_CHECKPOINT_RETENTION_MS / 1000;
      setNow(due);
      coord.expireSessionCheckpoint();
      expect(coord.getState()!.lastCheckpoint).not.toBeNull();
      expect(storage.alarms.at(-1)).toBe(due * 1000 + 60 * 60 * 1000);
      expect((await restore(coord, run2)).status).toBe(200);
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

    it("leaves the checkpoint alone while a run is in progress and looks again an hour later", async () => {
      const { coord, storage, setNow } = setup();
      expect((await putCheckpoint(coord, RUN, bytes(3))).status).toBe(200);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const data = bytes(4);
      let sent = false;
      const slow = new ReadableStream<Uint8Array>({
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
      const pending = upload(coord, RUN, slow, { sha256: sha256Hex(data), bytes: "4" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const later = NOW_SEC + SESSION_CHECKPOINT_RETENTION_MS / 1000;
      setNow(later);
      coord.expireSessionCheckpoint();
      // Should the upload fail, that alarm is what expires the old checkpoint
      expect(storage.alarms.at(-1)).toBe(later * 1000 + 60 * 60 * 1000);
      release();
      expect((await pending).status).toBe(200);
      expect((await restore(coord)).body).toEqual(data);
      expect(storage.alarms).toEqual([
        NOW_SEC * 1000 + SESSION_CHECKPOINT_RETENTION_MS,
        later * 1000 + 60 * 60 * 1000,
        later * 1000 + SESSION_CHECKPOINT_RETENTION_MS,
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
    const { lastCheckpoint: _, lastDeckRun: __, ...legacy } = state;
    const run = { repositoryId: "1", runId: 9, attempt: 1 };
    sql.exec(
      "UPDATE session_meta SET state_json = ? WHERE id = 1",
      JSON.stringify({ ...legacy, lastCheckpointRun: run }),
    );
    // That run's Actions artifact still holds the deck
    expect(store.getState()).toEqual({ ...state, lastCheckpoint: null, lastDeckRun: run });
    expect(store.getState()).not.toHaveProperty("lastCheckpointRun");
    sql.exec("UPDATE session_meta SET state_json = ? WHERE id = 1", JSON.stringify(legacy));
    expect(store.getState()).toEqual({ ...state, lastCheckpoint: null, lastDeckRun: null });
  });
});
