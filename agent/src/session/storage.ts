import {
  MAX_EVENT_BUFFER,
  MAX_PENDING_INPUTS,
  createInitialPersistence,
  makeConversationId,
  type AckStage,
  type ChatRecord,
  type ExecutionStatus,
  type PersistenceState,
  type RunEvent,
  type RunEventPayload,
  type RunRef,
  type SessionState,
  type ViewContext,
} from "../protocol";

/**
 * Minimal subset of Cloudflare's `SqlStorage` API so `ConversationStore` runs
 * natively on SQLite-backed Durable Objects and against real SQLite in tests.
 */
interface SqlStorageCursorLike {
  toArray(): Record<string, unknown>[];
  one(): Record<string, unknown>;
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlStorageCursorLike;
}

/** The message ids that started a run: each run's instruction, queued as its first input. */
const RUN_INSTRUCTION_IDS =
  "SELECT substr(key, length('dispatch:') + 1) FROM idempotency_keys WHERE key LIKE 'dispatch:%'";

export interface PendingInputRecord {
  messageId: string;
  text: string;
  viewContext?: ViewContext;
  sentToRunner: boolean;
  createdAt: string;
}

/** A dispatch the Worker has claimed but not yet attached a run to (see `reserveDispatch`). */
export interface DispatchReservation {
  messageId: string;
  previousStatus: ExecutionStatus;
  /** Epoch ms after which the claim is void: it blocks nothing and can no longer attach a run. */
  expiresAt: number;
  /** A workflow this dispatch started that could not be attached and that GitHub would not stop. */
  unstoppedRun: RunRef | null;
}

export interface ResumeBundle {
  fullReload: boolean;
  state: SessionState;
  chatMessages: ChatRecord[];
  jsxSnapshot: string;
  jsxFinalized: boolean;
  snapshotSeq: number;
  events: RunEvent[];
  droppedGap?: { fromSeq: number; toSeq: number };
}

const COMPACT_BATCH_SIZE = 100;

export class ConversationStore {
  private readonly sql: SqlStorageLike;

  constructor(sql: SqlStorageLike) {
    this.sql = sql;
    this.initSchema();
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_json TEXT NOT NULL,
        jsx_snapshot TEXT NOT NULL DEFAULT '',
        jsx_finalized INTEGER NOT NULL DEFAULT 0,
        snapshot_seq INTEGER NOT NULL DEFAULT 0,
        min_retained_seq INTEGER NOT NULL DEFAULT 1,
        current_assistant_msg_id TEXT
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS event_chunks (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        run_id INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        ack_stage TEXT,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_inputs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        view_context_json TEXT,
        sent_to_runner INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_claim (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        message_id TEXT NOT NULL,
        previous_status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        unstopped_run_json TEXT NOT NULL
      )
    `);
    // Claude Code session checkpoints as BLOB rows, by generation: state's lastCheckpoint names
    // the one served and pendingCheckpoint the active run's upload; any other is an upload in
    // progress or one that never finished.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_checkpoint_chunks (
        generation INTEGER NOT NULL,
        idx INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (generation, idx)
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      )
    `);
  }

  getState(): SessionState | null {
    const rows = this.sql.exec("SELECT state_json FROM session_meta WHERE id = 1").toArray();
    const row = rows[0];
    if (!row || typeof row.state_json !== "string") return null;
    // States stored while checkpoints were GitHub artifacts name a run instead: there is no
    // checkpoint here for them, so their next run starts a fresh session. That run is still the
    // last one whose Actions artifact holds the deck.
    const { lastCheckpointRun, ...state } = JSON.parse(row.state_json) as SessionState & {
      lastCheckpointRun?: RunRef | null;
    };
    return {
      ...state,
      lastCheckpoint: state.lastCheckpoint ?? null,
      pendingCheckpoint: state.pendingCheckpoint ?? null,
      lastDeckRun: state.lastDeckRun ?? lastCheckpointRun ?? null,
    };
  }

  initConversation(params: {
    repositoryId: string;
    issueNumber: number;
    issueUrl: string | null;
    title: string;
    targetRepos: string[];
  }): SessionState {
    const existing = this.getState();
    if (existing) {
      // Update metadata if issueUrl/title arrived
      const updated: SessionState = {
        ...existing,
        issueUrl: params.issueUrl ?? existing.issueUrl,
        title: params.title || existing.title,
        targetRepos: params.targetRepos.length > 0 ? params.targetRepos : existing.targetRepos,
        updatedAt: new Date().toISOString(),
      };
      this.saveState(updated);
      return updated;
    }

    const now = new Date().toISOString();
    const state: SessionState = {
      conversationId: makeConversationId(params.repositoryId, params.issueNumber),
      repositoryId: params.repositoryId,
      issueNumber: params.issueNumber,
      issueUrl: params.issueUrl,
      title: params.title,
      targetRepos: params.targetRepos,
      activeRun: null,
      lastCheckpoint: null,
      pendingCheckpoint: null,
      lastDeckRun: null,
      status: "idle",
      runnerConnection: "offline",
      revision: 0,
      lastSeq: 0,
      persistence: createInitialPersistence(),
      updatedAt: now,
    };

    this.sql.exec(
      `INSERT INTO session_meta (id, state_json, jsx_snapshot, jsx_finalized, snapshot_seq, min_retained_seq, current_assistant_msg_id)
       VALUES (1, ?, '', 0, 0, 1, NULL)`,
      JSON.stringify(state),
    );
    return state;
  }

  /** Persist `state` (stamping `updatedAt`) and return what was stored. */
  saveState(state: SessionState): SessionState {
    const stamped: SessionState = { ...state, updatedAt: new Date().toISOString() };
    this.sql.exec("UPDATE session_meta SET state_json = ? WHERE id = 1", JSON.stringify(stamped));
    return stamped;
  }

  getDispatchReservation(): DispatchReservation | null {
    const row = this.sql
      .exec(
        "SELECT message_id, previous_status, expires_at, unstopped_run_json FROM dispatch_claim WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return null;
    return {
      messageId: String(row.message_id),
      previousStatus: row.previous_status as ExecutionStatus,
      expiresAt: Number(row.expires_at),
      unstoppedRun: JSON.parse(String(row.unstopped_run_json)) as RunRef | null,
    };
  }

  setDispatchReservation(reservation: DispatchReservation): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO dispatch_claim (id, message_id, previous_status, expires_at, unstopped_run_json) VALUES (1, ?, ?, ?, ?)",
      reservation.messageId,
      reservation.previousStatus,
      reservation.expiresAt,
      JSON.stringify(reservation.unstoppedRun),
    );
  }

  clearDispatchReservation(): void {
    this.sql.exec("DELETE FROM dispatch_claim");
  }

  writeCheckpointChunk(generation: number, idx: number, data: Uint8Array): void {
    // SQLite-backed DOs bind a BLOB from an ArrayBuffer.
    const blob = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.sql.exec(
      "INSERT INTO session_checkpoint_chunks (generation, idx, data) VALUES (?, ?, ?)",
      generation,
      idx,
      blob,
    );
  }

  /** The generation's chunks in order. */
  readCheckpointChunks(generation: number): Uint8Array[] {
    return this.sql
      .exec(
        "SELECT data FROM session_checkpoint_chunks WHERE generation = ? ORDER BY idx ASC",
        generation,
      )
      .toArray()
      .map((row) => new Uint8Array(row.data as ArrayBuffer));
  }

  /** Drop every stored generation but those named (0 names none). */
  deleteCheckpointChunksExcept(keep: number, alsoKeep = 0): void {
    this.sql.exec(
      "DELETE FROM session_checkpoint_chunks WHERE generation NOT IN (?, ?)",
      keep,
      alsoKeep,
    );
  }

  deleteCheckpointGeneration(generation: number): void {
    this.sql.exec("DELETE FROM session_checkpoint_chunks WHERE generation = ?", generation);
  }

  hasIdempotencyKey(key: string): boolean {
    const rows = this.sql.exec("SELECT key FROM idempotency_keys WHERE key = ?", key).toArray();
    return rows.length > 0;
  }

  recordIdempotencyKey(key: string): boolean {
    if (this.hasIdempotencyKey(key)) return false;
    this.sql.exec(
      "INSERT INTO idempotency_keys (key, created_at) VALUES (?, ?)",
      key,
      new Date().toISOString(),
    );
    return true;
  }

  addChatMessage(record: ChatRecord): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO chat_messages (id, role, text, ack_stage, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      record.id,
      record.role,
      record.text,
      record.ackStage ?? null,
      record.createdAt,
    );
  }

  updateChatAckStage(messageId: string, stage: AckStage): void {
    const order: Record<AckStage, number> = {
      do_accepted: 1,
      runner_accepted: 2,
      model_accepted: 3,
    };
    const rows = this.sql
      .exec("SELECT ack_stage FROM chat_messages WHERE id = ?", messageId)
      .toArray();
    const current = rows[0]?.ack_stage as AckStage | null | undefined;
    if (current && order[current] >= order[stage]) return;
    this.sql.exec("UPDATE chat_messages SET ack_stage = ? WHERE id = ?", stage, messageId);
  }

  appendAssistantDelta(runId: number, attempt: number, delta: string): void {
    if (!delta) return;
    const meta = this.getMetaRow();
    const expectedId = `assistant-${runId}-${attempt}`;
    if (meta.current_assistant_msg_id !== expectedId) {
      this.addChatMessage({
        id: expectedId,
        role: "assistant",
        text: delta,
        createdAt: new Date().toISOString(),
      });
      this.sql.exec(
        "UPDATE session_meta SET current_assistant_msg_id = ? WHERE id = 1",
        expectedId,
      );
      return;
    }
    this.sql.exec("UPDATE chat_messages SET text = text || ? WHERE id = ?", delta, expectedId);
  }

  listChatMessages(): ChatRecord[] {
    const rows = this.sql
      .exec("SELECT id, role, text, ack_stage, created_at FROM chat_messages ORDER BY seq ASC")
      .toArray();
    return rows.map((r) => ({
      id: String(r.id),
      role: r.role as ChatRecord["role"],
      text: String(r.text),
      ackStage: typeof r.ack_stage === "string" ? (r.ack_stage as AckStage) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  enqueuePendingInput(
    messageId: string,
    text: string,
    viewContext?: ViewContext,
  ): { ok: true } | { ok: false; reason: "duplicate" | "queue_full" } {
    if (this.hasIdempotencyKey(`input:${messageId}`)) {
      return { ok: false, reason: "duplicate" };
    }
    // Checked before the key is recorded, so input refused here can be sent again later. The
    // run's own instruction waiting in the queue does not take a follow-up's place.
    const countRows = this.sql
      .exec(
        `SELECT COUNT(*) AS cnt FROM pending_inputs
         WHERE sent_to_runner = 0 AND message_id NOT IN (${RUN_INSTRUCTION_IDS})`,
      )
      .toArray();
    const pendingCount = Number(countRows[0]?.cnt ?? 0);
    if (pendingCount >= MAX_PENDING_INPUTS) {
      return { ok: false, reason: "queue_full" };
    }
    this.recordIdempotencyKey(`input:${messageId}`);

    const now = new Date().toISOString();
    this.addChatMessage({
      id: messageId,
      role: "user",
      text,
      ackStage: "do_accepted",
      createdAt: now,
    });
    this.sql.exec(
      `INSERT INTO pending_inputs (message_id, text, view_context_json, sent_to_runner, created_at)
       VALUES (?, ?, ?, 0, ?)`,
      messageId,
      text,
      viewContext ? JSON.stringify(viewContext) : null,
      now,
    );
    return { ok: true };
  }

  /**
   * Queue a dispatched run's instruction ahead of every unsent input, so its runner reads it
   * first, and mark its id as taken so a browser input cannot reuse it. An earlier run's
   * instruction that its runner never read is dropped: that run is over. Follow-ups typed for
   * it stay queued behind the new instruction.
   */
  enqueueRunInstruction(messageId: string, text: string): void {
    this.recordIdempotencyKey(`input:${messageId}`);
    this.sql.exec(
      `DELETE FROM pending_inputs
       WHERE sent_to_runner = 0 AND message_id IN (${RUN_INSTRUCTION_IDS})`,
    );
    this.sql.exec(
      `INSERT INTO pending_inputs (seq, message_id, text, view_context_json, sent_to_runner, created_at)
       VALUES ((SELECT IFNULL(MIN(seq), 0) - 1 FROM pending_inputs), ?, ?, NULL, 0, ?)`,
      messageId,
      text,
      new Date().toISOString(),
    );
  }

  getUnsentPendingInputs(): PendingInputRecord[] {
    const rows = this.sql
      .exec(
        `SELECT message_id, text, view_context_json, sent_to_runner, created_at
         FROM pending_inputs WHERE sent_to_runner = 0 ORDER BY seq ASC`,
      )
      .toArray();
    return rows.map((r) => ({
      messageId: String(r.message_id),
      text: String(r.text),
      viewContext:
        typeof r.view_context_json === "string"
          ? (JSON.parse(r.view_context_json) as ViewContext)
          : undefined,
      sentToRunner: Number(r.sent_to_runner) === 1,
      createdAt: String(r.created_at),
    }));
  }

  markPendingInputSent(messageId: string): void {
    this.sql.exec("UPDATE pending_inputs SET sent_to_runner = 1 WHERE message_id = ?", messageId);
  }

  /**
   * Append an event chunk to SQLite without rewriting the full JSX snapshot on every token.
   * Deduplicates by `eventId` so runner reconnects / retries never produce duplicate events.
   */
  appendRunEvent(params: {
    eventId: string;
    runId: number;
    attempt: number;
    revision: number;
    payload: RunEventPayload;
  }): { event: RunEvent; duplicate: boolean } {
    const existing = this.sql
      .exec(
        "SELECT seq, run_id, attempt, revision, payload_json FROM event_chunks WHERE event_id = ?",
        params.eventId,
      )
      .toArray();
    if (existing[0]) {
      const row = existing[0];
      return {
        duplicate: true,
        event: {
          version: 1,
          runId: Number(row.run_id),
          attempt: Number(row.attempt),
          seq: Number(row.seq),
          revision: Number(row.revision),
          event: JSON.parse(String(row.payload_json)) as RunEventPayload,
        },
      };
    }

    const state = this.getState();
    if (!state) {
      throw new Error("Conversation not initialized");
    }

    const nextSeq = state.lastSeq + 1;
    let nextRevision = state.revision;
    if (params.payload.type === "jsx.reset") {
      nextRevision = Math.max(state.revision + 1, params.revision);
      this.sql.exec(
        "UPDATE session_meta SET jsx_snapshot = '', jsx_finalized = 0, snapshot_seq = ? WHERE id = 1",
        nextSeq,
      );
    } else if (params.revision > nextRevision) {
      nextRevision = params.revision;
    }

    const event: RunEvent = {
      version: 1,
      runId: params.runId,
      attempt: params.attempt,
      seq: nextSeq,
      revision: nextRevision,
      event: params.payload,
    };

    this.sql.exec(
      `INSERT INTO event_chunks (seq, event_id, run_id, attempt, revision, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      nextSeq,
      params.eventId,
      params.runId,
      params.attempt,
      nextRevision,
      JSON.stringify(params.payload),
      new Date().toISOString(),
    );

    if (params.payload.type === "text.delta") {
      this.appendAssistantDelta(params.runId, params.attempt, params.payload.text);
    } else if (params.payload.type === "input.ack") {
      this.updateChatAckStage(params.payload.messageId, params.payload.stage);
    }

    const updatedState: SessionState = {
      ...state,
      lastSeq: nextSeq,
      revision: nextRevision,
      status: params.payload.type === "run.status" ? params.payload.status : state.status,
      persistence:
        params.payload.type === "persistence.update"
          ? { ...state.persistence, ...params.payload.persistence }
          : state.persistence,
    };
    this.saveState(updatedState);

    this.compactIfNeeded();

    return { event, duplicate: false };
  }

  /**
   * Compact oldest event chunks into `jsx_snapshot` when buffer exceeds MAX_EVENT_BUFFER.
   * Keeps per-token writes O(1) append-only while bounding SQLite row count.
   */
  compactIfNeeded(): void {
    const countRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM event_chunks").toArray()[0];
    const count = Number(countRow?.cnt ?? 0);
    if (count <= MAX_EVENT_BUFFER) return;

    const toCompact = Math.max(COMPACT_BATCH_SIZE, count - MAX_EVENT_BUFFER);
    const rows = this.sql
      .exec("SELECT seq, payload_json FROM event_chunks ORDER BY seq ASC LIMIT ?", toCompact)
      .toArray();
    if (rows.length === 0) return;

    const meta = this.getMetaRow();
    let jsxSnapshot = typeof meta.jsx_snapshot === "string" ? meta.jsx_snapshot : "";
    let lastCompactedSeq = Number(meta.snapshot_seq ?? 0);

    for (const row of rows) {
      const seq = Number(row.seq);
      const payload = JSON.parse(String(row.payload_json)) as RunEventPayload;
      if (payload.type === "jsx.reset") {
        jsxSnapshot = "";
      } else if (payload.type === "jsx.delta") {
        jsxSnapshot += payload.text;
      }
      lastCompactedSeq = seq;
    }

    this.sql.exec(
      "UPDATE session_meta SET jsx_snapshot = ?, snapshot_seq = ?, min_retained_seq = ? WHERE id = 1",
      jsxSnapshot,
      lastCompactedSeq,
      lastCompactedSeq + 1,
    );
    this.sql.exec("DELETE FROM event_chunks WHERE seq <= ?", lastCompactedSeq);
  }

  /**
   * Reconstruct the full JSX source (snapshot + uncompacted jsx.delta chunks) for export/persistence.
   */
  getCurrentJsx(): { jsx: string; finalized: boolean; revision: number } {
    const state = this.getState();
    if (!state) return { jsx: "", finalized: false, revision: 0 };
    const meta = this.getMetaRow();
    let jsx = typeof meta.jsx_snapshot === "string" ? meta.jsx_snapshot : "";
    const snapshotSeq = Number(meta.snapshot_seq ?? 0);

    const rows = this.sql
      .exec("SELECT payload_json FROM event_chunks WHERE seq > ? ORDER BY seq ASC", snapshotSeq)
      .toArray();
    for (const row of rows) {
      const payload = JSON.parse(String(row.payload_json)) as RunEventPayload;
      if (payload.type === "jsx.reset") jsx = "";
      else if (payload.type === "jsx.delta") jsx += payload.text;
    }
    return {
      jsx,
      finalized: Number(meta.jsx_finalized ?? 0) === 1,
      revision: state.revision,
    };
  }

  markJsxFinalized(finalJsx?: string): void {
    const state = this.getState();
    if (!state) return;
    const jsxToStore = finalJsx ?? this.getCurrentJsx().jsx;
    this.sql.exec(
      "UPDATE session_meta SET jsx_snapshot = ?, jsx_finalized = 1, snapshot_seq = ? WHERE id = 1",
      jsxToStore,
      state.lastSeq,
    );
  }

  /**
   * Build a resume snapshot + delta event stream for browser reconnect (`afterSeq`).
   */
  buildResumeBundle(afterSeq: number): ResumeBundle {
    const state = this.getState();
    if (!state) {
      throw new Error("Conversation not initialized");
    }
    const meta = this.getMetaRow();
    const minRetainedSeq = Number(meta.min_retained_seq ?? 1);
    const snapshotSeq = Number(meta.snapshot_seq ?? 0);
    const jsxFinalized = Number(meta.jsx_finalized ?? 0) === 1;

    const needsSnapshot = afterSeq === 0 || afterSeq < minRetainedSeq - 1;
    const queryFromSeq = needsSnapshot ? snapshotSeq : afterSeq;

    const rows = this.sql
      .exec(
        "SELECT seq, run_id, attempt, revision, payload_json FROM event_chunks WHERE seq > ? ORDER BY seq ASC",
        queryFromSeq,
      )
      .toArray();

    const events: RunEvent[] = rows.map((row) => ({
      version: 1,
      runId: Number(row.run_id),
      attempt: Number(row.attempt),
      seq: Number(row.seq),
      revision: Number(row.revision),
      event: JSON.parse(String(row.payload_json)) as RunEventPayload,
    }));

    const droppedGap =
      afterSeq > 0 && afterSeq < minRetainedSeq - 1
        ? { fromSeq: afterSeq + 1, toSeq: minRetainedSeq - 1 }
        : undefined;

    return {
      fullReload: needsSnapshot,
      state,
      chatMessages: this.listChatMessages(),
      jsxSnapshot: needsSnapshot && typeof meta.jsx_snapshot === "string" ? meta.jsx_snapshot : "",
      jsxFinalized,
      snapshotSeq,
      events,
      droppedGap,
    };
  }

  /**
   * Purge temporary event chunks ONLY after GitHub persistence (artifact + session) is confirmed (Spec §5.1 & §10).
   */
  purgeTemporaryBuffersIfConfirmed(persistence: Partial<PersistenceState>): {
    state: SessionState;
    purged: boolean;
  } | null {
    const state = this.getState();
    if (!state) return null;
    const nextPersistence: PersistenceState = { ...state.persistence, ...persistence };
    const nextState = this.saveState({ ...state, persistence: nextPersistence });

    // Only purge temporary delta chunks when artifact save is explicitly confirmed
    if (nextPersistence.artifactSaved !== "saved") {
      return { state: nextState, purged: false };
    }

    const { jsx } = this.getCurrentJsx();
    this.sql.exec(
      "UPDATE session_meta SET jsx_snapshot = ?, jsx_finalized = 1, snapshot_seq = ?, min_retained_seq = ? WHERE id = 1",
      jsx,
      nextState.lastSeq,
      nextState.lastSeq + 1,
    );
    this.sql.exec("DELETE FROM event_chunks");
    this.sql.exec("DELETE FROM pending_inputs WHERE sent_to_runner = 1");
    return { state: nextState, purged: true };
  }

  private getMetaRow(): Record<string, unknown> {
    const rows = this.sql
      .exec(
        "SELECT jsx_snapshot, jsx_finalized, snapshot_seq, min_retained_seq, current_assistant_msg_id FROM session_meta WHERE id = 1",
      )
      .toArray();
    if (!rows[0]) throw new Error("Conversation not initialized");
    return rows[0];
  }
}
