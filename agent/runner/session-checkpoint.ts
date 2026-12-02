import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import * as v from "valibot";
import {
  MAX_SESSION_CHECKPOINT_BYTES,
  SESSION_BYTES_HEADER,
  SESSION_SHA256_HEADER,
} from "../src/protocol";

/**
 * Claude Code's session checkpoint, kept in the conversation's Durable Object between runs.
 *
 * Both ends run on the host, outside the AWF sandbox: the relay captures the session when the
 * bridge reports Claude has exited, and a pre-agent step restores it before the bridge starts.
 * The session directory is under /tmp/gh-aw, which the sandbox mounts read-write, so whatever is
 * in it was written by sandboxed code and is checked before it leaves the runner.
 */

const SessionIdSchema = v.pipe(v.string(), v.uuid());

const SessionSelectorFileSchema = v.object({
  version: v.literal(1),
  engine: v.literal("claude"),
  id: SessionIdSchema,
});

/** Claude Code's config dir in the workflow (`CLAUDE_CONFIG_DIR` there says the same). */
export const DEFAULT_CLAUDE_CONFIG_DIR = "/tmp/gh-aw/agent/claude-session/claude";

/** The file in the session directory naming the session to resume (written by the bridge). */
export const SESSION_SELECTOR_FILE = "session.json";

/**
 * Directories of Claude Code's config dir that hold a session's state. Only entries whose path
 * names the session are kept (`projects/<cwd>/<id>.jsonl`, `projects/<cwd>/<id>/…`,
 * `tasks/<id>/…`, `todos/<id>-…`), so sessions other than the one resumed never pile up.
 */
const SESSION_ROOTS = ["projects", "tasks", "todos"] as const;

/** Uncompressed, a session larger than this is not kept (nor restored). */
export const MAX_SESSION_RAW_BYTES = 64 * 1024 * 1024;

const ARCHIVE_MAGIC = Buffer.from("claude-session-v1\n");

/** The session id `session.json` names, if any; throws when the file is not one the bridge wrote. */
export function readSessionId(sessionDir: string): string | undefined {
  const file = path.join(sessionDir, SESSION_SELECTOR_FILE);
  if (!fs.existsSync(file)) return undefined;
  return parseSessionSelector(fs.readFileSync(file, "utf8"));
}

function parseSessionSelector(text: string): string {
  const parsed = v.safeParse(SessionSelectorFileSchema, JSON.parse(text));
  if (!parsed.success) {
    throw new Error("Invalid Claude session.json");
  }
  return parsed.output.id;
}

export function isSessionId(value: unknown): value is string {
  return v.is(SessionIdSchema, value);
}

/** Name `sessionId` as the session to resume (atomically: a reader never sees half a file). */
export function writeSessionId(sessionDir: string, sessionId: string): void {
  if (!v.safeParse(SessionIdSchema, sessionId).success) {
    throw new Error(`Refusing to save non-UUID Claude session ID: ${sessionId}`);
  }
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(sessionDir, `session-${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, engine: "claude", id: sessionId })}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  fs.renameSync(tmp, path.join(sessionDir, SESSION_SELECTOR_FILE));
}

/** Why a session is not kept. Each refusal recurs on every later save, so the checkpoint is dropped. */
export type CheckpointRefusal =
  | "session_checkpoint_incomplete"
  | "session_checkpoint_unsafe"
  | "session_checkpoint_contains_credential"
  | "session_checkpoint_too_large";

export type CapturedCheckpoint =
  | { kind: "none" }
  | { kind: "refused"; code: CheckpointRefusal; message: string }
  /** Reading it failed for some other reason: nothing is dropped, the next save may succeed. */
  | { kind: "unreadable"; message: string }
  | { kind: "archive"; archive: Buffer; sha256: string };

class Refusal extends Error {
  constructor(
    readonly code: CheckpointRefusal,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Values of the host's environment that look like secrets. A session containing one exactly is
 * not kept. Generic token patterns are not refused: they fire on example tokens in files Claude
 * read, and the checkpoint is stored privately, unlike the run's logs.
 */
export function hostSecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(
      ([name, value]) =>
        /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i.test(name) &&
        value !== undefined &&
        value.length >= 8,
    )
    .map(([, value]) => value!);
}

/**
 * Every entry under `relative` that is not a directory (relative paths), refusing symbolic links
 * anywhere; what is kept is checked to be a regular file when it is read.
 */
function walk(root: string, relative: string, out: string[]): void {
  const stat = fs.lstatSync(path.join(root, relative));
  if (stat.isSymbolicLink()) {
    throw new Refusal("session_checkpoint_unsafe", `Session path ${relative} is a symbolic link`);
  }
  if (!stat.isDirectory()) {
    out.push(relative);
    return;
  }
  for (const name of fs.readdirSync(path.join(root, relative))) {
    walk(root, `${relative}/${name}`, out);
  }
}

/**
 * Read a walked file without following a link put in its place since: sandboxed processes can
 * still write to the session directory while the relay reads it.
 */
function readRegularFile(file: string, relative: string, budget: number): Buffer {
  let fd: number;
  try {
    // Non-blocking, so a FIFO put in its place cannot stall the open; fstat then refuses it.
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ELOOP") throw err;
    throw new Refusal("session_checkpoint_unsafe", `Session path ${relative} is a symbolic link`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Refusal(
        "session_checkpoint_unsafe",
        `Session path ${relative} is not a regular file`,
      );
    }
    if (stat.size > budget) {
      throw new Refusal(
        "session_checkpoint_too_large",
        `The session is over the ${MAX_SESSION_RAW_BYTES}-byte limit (at ${relative})`,
      );
    }
    // At most what fstat said: a file still growing cannot make the read unbounded.
    const data = Buffer.alloc(stat.size);
    return data.subarray(0, fs.readSync(fd, data, 0, stat.size, 0));
  } finally {
    fs.closeSync(fd);
  }
}

function serialize(files: Array<{ path: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [ARCHIVE_MAGIC];
  for (const file of files) {
    const name = Buffer.from(file.path);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(name.byteLength, 0);
    header.writeUInt32BE(file.data.byteLength, 4);
    parts.push(header, name, file.data);
  }
  return Buffer.concat(parts);
}

/**
 * Read the session `sessionDir` holds into a gzipped archive. Called the moment Claude has exited:
 * once the agent step ends, gh-aw's secret redaction rewrites the files under /tmp/gh-aw in place.
 */
export function captureSessionCheckpoint(
  sessionDir: string,
  secrets: readonly string[],
  maxArchiveBytes = MAX_SESSION_CHECKPOINT_BYTES,
): CapturedCheckpoint {
  try {
    const dirStat = fs.lstatSync(sessionDir, { throwIfNoEntry: false });
    if (!dirStat) return { kind: "none" };
    if (!dirStat.isDirectory()) {
      throw new Refusal("session_checkpoint_unsafe", "The session directory is not a directory");
    }
    const relatives: string[] = [];
    for (const name of [SESSION_SELECTOR_FILE, ...SESSION_ROOTS]) {
      if (fs.lstatSync(path.join(sessionDir, name), { throwIfNoEntry: false })) {
        walk(sessionDir, name, relatives);
      }
    }
    let sessionId: string | undefined;
    try {
      sessionId = readSessionId(sessionDir);
    } catch (err) {
      throw new Refusal("session_checkpoint_unsafe", (err as Error).message);
    }
    if (!sessionId) return { kind: "none" };

    const kept = relatives.filter(
      (rel) => rel === SESSION_SELECTOR_FILE || rel.includes(sessionId),
    );
    // Claude names its session before it writes any of it: without the transcript there is
    // nothing to resume, and `--resume` would fail every later run the same way.
    if (!kept.some((rel) => isTranscriptOf(rel, sessionId))) {
      throw new Refusal(
        "session_checkpoint_incomplete",
        `Session ${sessionId} has no transcript to resume`,
      );
    }
    let budget = MAX_SESSION_RAW_BYTES;
    const files = kept.map((rel) => {
      const data = readRegularFile(path.join(sessionDir, rel), rel, budget);
      budget -= data.byteLength;
      return { path: rel, data };
    });
    for (const file of files) {
      if (secrets.some((secret) => file.data.includes(secret))) {
        throw new Refusal(
          "session_checkpoint_contains_credential",
          `Session file ${file.path} contains a credential held by the runner`,
        );
      }
    }
    const archive = gzipSync(serialize(files));
    if (archive.byteLength > maxArchiveBytes) {
      throw new Refusal(
        "session_checkpoint_too_large",
        `The compressed session is ${archive.byteLength} bytes, over the ${maxArchiveBytes}-byte limit`,
      );
    }
    return { kind: "archive", archive, sha256: sha256Hex(archive) };
  } catch (err) {
    if (err instanceof Refusal) return { kind: "refused", code: err.code, message: err.message };
    return { kind: "unreadable", message: err instanceof Error ? err.message : String(err) };
  }
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Claude Code's transcript of a session: `projects/<cwd>/<id>.jsonl`. */
function isTranscriptOf(rel: string, sessionId: string): boolean {
  return rel.startsWith("projects/") && rel.endsWith(`/${sessionId}.jsonl`);
}

/** A path from an archive, accepted only when it stays inside one of the session's own roots. */
function isSessionPath(rel: string): boolean {
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\\"))) {
    return false;
  }
  return (
    rel === SESSION_SELECTOR_FILE || (parts.length > 1 && SESSION_ROOTS.some((r) => r === parts[0]))
  );
}

interface SessionFile {
  path: string;
  data: Buffer;
}

/**
 * The files an archive made by `captureSessionCheckpoint` holds, refusing one that is damaged,
 * strays outside the session's roots, or holds no transcript of the session it names.
 */
export function readSessionArchive(archive: Uint8Array): SessionFile[] {
  const raw = gunzipSync(archive, { maxOutputLength: MAX_SESSION_RAW_BYTES + 1024 * 1024 });
  if (!raw.subarray(0, ARCHIVE_MAGIC.byteLength).equals(ARCHIVE_MAGIC)) {
    throw new Error("Not a Claude session checkpoint");
  }
  const files: SessionFile[] = [];
  let offset = ARCHIVE_MAGIC.byteLength;
  while (offset < raw.byteLength) {
    if (offset + 8 > raw.byteLength) throw new Error("Truncated session checkpoint");
    const nameLength = raw.readUInt32BE(offset);
    const dataLength = raw.readUInt32BE(offset + 4);
    const end = offset + 8 + nameLength + dataLength;
    if (end > raw.byteLength) throw new Error("Truncated session checkpoint");
    const rel = raw.subarray(offset + 8, offset + 8 + nameLength).toString("utf8");
    if (!isSessionPath(rel)) throw new Error(`Session checkpoint holds a stray path: ${rel}`);
    files.push({ path: rel, data: raw.subarray(offset + 8 + nameLength, end) });
    offset = end;
  }
  // session.json must name a session whose transcript the archive holds: nothing else resumes.
  const selector = files.find((file) => file.path === SESSION_SELECTOR_FILE);
  const sessionId = selector && parseSessionSelector(selector.data.toString("utf8"));
  if (!sessionId || !files.some((file) => isTranscriptOf(file.path, sessionId))) {
    throw new Error("Session checkpoint holds no transcript of the session it names");
  }
  return files;
}

/** Write a session's files into `sessionDir`, which must not hold any of them yet. */
export function writeSessionFiles(files: SessionFile[], sessionDir: string): void {
  // Only the session directory and what is under it are private: its parents are shared with
  // the sandbox's other users of /tmp/gh-aw (the bridge writes slide-output next to it).
  fs.mkdirSync(path.dirname(sessionDir), { recursive: true });
  for (const file of files) {
    const target = path.join(sessionDir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, file.data, { mode: 0o600, flag: "wx" });
  }
}

/** Write an archive made by `captureSessionCheckpoint` into an empty `sessionDir`. */
export function restoreSessionArchive(archive: Uint8Array, sessionDir: string): void {
  writeSessionFiles(readSessionArchive(archive), sessionDir);
}

/** The Worker's checkpoint endpoint for a run, next to the runner socket it was dispatched with. */
export function sessionUrlFromWorkerWsUrl(workerWsUrl: string): string {
  const url = new URL(workerWsUrl);
  url.protocol = url.protocol === "ws:" ? "http:" : "https:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/session`;
  return url.toString();
}

export interface CheckpointEndpoint {
  url: string;
  getOidcToken: () => Promise<string>;
  fetchFn?: typeof fetch;
  /** Tries for a request that fails in transit or with a 5xx/409 (default 3). */
  attempts?: number;
  retryDelayMs?: number;
  /**
   * How long one try may take (default 30 s): three of them and the waits between fit within the
   * bridge's 120 s wait for the run's completion report.
   */
  attemptTimeoutMs?: number;
}

async function request(
  endpoint: CheckpointEndpoint,
  init: RequestInit,
  retryable: (status: number) => boolean,
): Promise<Response> {
  const attempts = endpoint.attempts ?? 3;
  const fetchFn = endpoint.fetchFn ?? fetch;
  for (let attempt = 1; ; attempt++) {
    let res: Response | null = null;
    let failure: unknown = null;
    try {
      const token = await endpoint.getOidcToken();
      res = await fetchFn(endpoint.url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(endpoint.attemptTimeoutMs ?? 30_000),
      });
    } catch (err) {
      failure = err;
    }
    if (res && !retryable(res.status)) return res;
    if (attempt >= attempts) {
      if (res) return res;
      throw failure;
    }
    await res?.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, (endpoint.retryDelayMs ?? 1000) * attempt));
  }
}

const transient = (status: number) => status >= 500 || status === 409;

export type SaveOutcome = { saved: true } | { saved: false; code?: string; message?: string };

/**
 * Upload a captured checkpoint and wait for the Worker to confirm it is the one the next run gets.
 * A refusal drops the stored checkpoint instead: it would recur on every later save and pin the
 * conversation to an ever older one, while without one the next run is handed the current deck.
 */
export async function saveSessionCheckpoint(
  captured: CapturedCheckpoint,
  endpoint: CheckpointEndpoint,
): Promise<SaveOutcome> {
  if (captured.kind === "none") return { saved: false };
  if (captured.kind === "unreadable") {
    return {
      saved: false,
      code: "session_checkpoint_not_saved",
      message: `The session could not be read: ${captured.message}`,
    };
  }
  try {
    if (captured.kind === "archive") {
      const res = await request(
        endpoint,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/gzip",
            [SESSION_SHA256_HEADER]: captured.sha256,
            [SESSION_BYTES_HEADER]: String(captured.archive.byteLength),
          },
          body: new Uint8Array(captured.archive),
        },
        transient,
      );
      if (res.ok) return { saved: true };
      if (res.status !== 413) {
        return {
          saved: false,
          code: "session_checkpoint_not_saved",
          message: `The Worker refused the session checkpoint (${res.status})`,
        };
      }
      captured = {
        kind: "refused",
        code: "session_checkpoint_too_large",
        message: "The Worker refused the session checkpoint as too large",
      };
    }
    const res = await request(endpoint, { method: "DELETE" }, transient);
    return {
      saved: false,
      code: captured.code,
      message: `${captured.message}; ${res.ok ? "the next run starts a new session" : `dropping the stored checkpoint failed (${res.status})`}`,
    };
  } catch (err) {
    return {
      saved: false,
      code: "session_checkpoint_not_saved",
      message: `The session checkpoint could not be sent: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** A stored checkpoint that will not restore however often it is fetched. */
class DamagedCheckpoint extends Error {}

/**
 * The checkpoint's bytes as stored (undefined: there is none). A download that does not match
 * its size and SHA-256 is fetched once more before the checkpoint is taken to be damaged.
 */
async function downloadSessionArchive(
  endpoint: CheckpointEndpoint,
): Promise<Uint8Array | undefined> {
  for (let download = 1; ; download++) {
    // 403 too: the Worker attaches the run to the conversation only once GitHub has named it.
    const res = await request(
      endpoint,
      { method: "GET" },
      (status) => transient(status) || status === 403,
    );
    if (res.status === 204) return undefined;
    if (res.status !== 200) {
      throw new Error(`The Worker did not return the session checkpoint (${res.status})`);
    }
    const archive = new Uint8Array(await res.arrayBuffer());
    if (
      archive.byteLength === Number(res.headers.get(SESSION_BYTES_HEADER)) &&
      sha256Hex(archive) === res.headers.get(SESSION_SHA256_HEADER)
    ) {
      return archive;
    }
    if (download === 2) {
      throw new DamagedCheckpoint(
        "The session checkpoint arrived damaged twice (size or SHA-256 mismatch)",
      );
    }
  }
}

/**
 * Restore the conversation's checkpoint into `sessionDir` before Claude starts. Returns whether
 * there was one; throws when there is one that could not be restored, which fails the run rather
 * than let Claude start a session unrelated to the conversation.
 */
export async function restoreSessionCheckpoint(
  sessionDir: string,
  endpoint: CheckpointEndpoint,
): Promise<"restored" | "none"> {
  let files: SessionFile[];
  try {
    const archive = await downloadSessionArchive(endpoint);
    if (!archive) return "none";
    try {
      files = readSessionArchive(archive);
    } catch (err) {
      throw new DamagedCheckpoint((err as Error).message);
    }
  } catch (err) {
    if (!(err instanceof DamagedCheckpoint)) throw err;
    // One that cannot be restored never will be: drop it, so the next run starts a new session
    // (and is handed the deck) rather than fail the same way until the checkpoint expires.
    const dropped = await request(endpoint, { method: "DELETE" }, transient).then(
      (r) => r.ok,
      () => false,
    );
    throw new Error(
      `${err.message}; ${dropped ? "dropped it, so the next run starts a new session" : "dropping it failed too"}`,
      { cause: err },
    );
  }
  // A failure here is this runner's (a file already there, a full disk), not the checkpoint's:
  // it fails the run but keeps the checkpoint.
  writeSessionFiles(files, sessionDir);
  return "restored";
}
