import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_PI_SESSION_DIR,
  MAX_SESSION_RAW_BYTES,
  captureSessionCheckpoint,
  findSessionFile,
  readSessionId,
  restoreSessionArchive,
  restoreSessionCheckpoint,
  saveSessionCheckpoint,
  sessionUrlFromWorkerWsUrl,
  sha256Hex,
  writeSessionId,
  type CapturedCheckpoint,
  type CheckpointEndpoint,
} from "../runner/session-checkpoint";
import {
  MAX_SESSION_CHECKPOINT_BYTES,
  SESSION_BYTES_HEADER,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
} from "../src/protocol";

const ID = "6f1c1e9e-3d0a-4b8e-9a77-0c1d2e3f4a5b";
const OTHER = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
/** Pi's file of session ID, as Pi names it in its session directory. */
const T = `sessions/2026-12-17T00-00-00-000Z_${ID}.jsonl`;
const SELECTOR = JSON.stringify({ version: 1, engine: "pi", id: ID });

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-ckpt-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string | Buffer): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A session directory laid out as the bridge and Pi lay it out, with one other session in it. */
function sessionDir(): string {
  const dir = path.join(tempDir(), "pi");
  write(dir, "session.json", SELECTOR);
  write(dir, T, '{"type":"session","version":3}\n');
  write(dir, `sessions/2026-12-16T00-00-00-000Z_${OTHER}.jsonl`, "other session");
  write(dir, "settings.json", "{}");
  return dir;
}

/** A token shaped like a signed JWT carrying `claims`. */
function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.${"s1gn4tur3_-".repeat(3)}`;
}

function filesUnder(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const full = path.join(root, rel);
    for (const name of fs.readdirSync(full)) {
      const child = rel ? `${rel}/${name}` : name;
      if (fs.statSync(path.join(root, child)).isDirectory()) walk(child);
      else out[child] = fs.readFileSync(path.join(root, child), "utf8");
    }
  };
  walk("");
  return out;
}

function archiveOf(captured: CapturedCheckpoint): Buffer {
  if (captured.kind !== "archive") throw new Error(`expected an archive, got ${captured.kind}`);
  return captured.archive;
}

/** A raw (uncompressed) archive in the checkpoint's format, for malformed-input tests. */
function rawArchive(entries: Array<[string, string]>, magic = "pi-session-v1\n"): Buffer {
  const parts = [Buffer.from(magic)];
  for (const [name, data] of entries) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(Buffer.byteLength(name), 0);
    header.writeUInt32BE(Buffer.byteLength(data), 4);
    parts.push(header, Buffer.from(name), Buffer.from(data));
  }
  return Buffer.concat(parts);
}

describe("capturing the session", () => {
  it("keeps exactly the resumed session's files and restores them as they were", () => {
    const dir = sessionDir();
    const opened = vi.spyOn(fs, "openSync");
    const closed = vi.spyOn(fs, "closeSync");
    const captured = captureSessionCheckpoint(dir);
    // Every file it opened, it closed
    expect(opened).toHaveBeenCalledTimes(2);
    expect(closed.mock.calls.map(([fd]) => fd)).toEqual(
      opened.mock.results.map((r) => r.value as number),
    );
    opened.mockRestore();
    closed.mockRestore();
    const archive = archiveOf(captured);
    expect(captured).toMatchObject({ kind: "archive", sha256: sha256Hex(archive) });

    const restored = path.join(tempDir(), "restored", "pi");
    restoreSessionArchive(archive, restored);
    expect(fs.statSync(restored).mode & 0o777).toBe(0o700);
    // Its parent is shared: the bridge writes slide-output next to it
    expect(fs.statSync(path.dirname(restored)).mode & 0o777).not.toBe(0o700);
    expect(filesUnder(restored)).toEqual({
      "session.json": SELECTOR,
      [T]: '{"type":"session","version":3}\n',
    });
    expect(readSessionId(restored)).toBe(ID);
    expect(findSessionFile(restored, ID)).toBe(path.join(restored, T));
    expect(fs.statSync(path.join(restored, "session.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(restored, "sessions")).mode & 0o777).toBe(0o700);
  });

  it("has nothing to keep without a session directory or a session.json", () => {
    expect(captureSessionCheckpoint(path.join(tempDir(), "missing"))).toEqual({
      kind: "none",
    });
    const dir = tempDir();
    write(dir, T, "x");
    expect(captureSessionCheckpoint(dir)).toEqual({ kind: "none" });
  });

  it("refuses a session whose transcript was never written: there is nothing to resume", () => {
    const dir = sessionDir();
    fs.rmSync(path.join(dir, T));
    expect(captureSessionCheckpoint(dir)).toEqual({
      kind: "refused",
      code: "session_checkpoint_incomplete",
      message: `Session ${ID} has no transcript to resume`,
    });
    // A file in a directory of its own, or not named as Pi names one, is not it
    write(dir, `sessions/nested/t_${ID}.jsonl`, "{}");
    write(dir, `sessions/${ID}.jsonl`, "{}");
    write(dir, `sessions/t_${ID}.json`, "{}");
    expect(captureSessionCheckpoint(dir).kind).toBe("refused");
    write(dir, `sessions/t_${ID}.jsonl`, "{}");
    expect(captureSessionCheckpoint(dir).kind).toBe("archive");
  });

  it("refuses a session.json the bridge did not write", () => {
    const dir = tempDir();
    write(dir, "session.json", JSON.stringify({ version: 1, engine: "pi", id: "not-a-uuid" }));
    expect(captureSessionCheckpoint(dir)).toEqual({
      kind: "refused",
      code: "session_checkpoint_unsafe",
      message: "Invalid Pi session.json",
    });
    // A Claude Code one from before Pi names nothing Pi can resume
    write(dir, "session.json", JSON.stringify({ version: 1, engine: "claude", id: ID }));
    expect(captureSessionCheckpoint(dir)).toMatchObject({ code: "session_checkpoint_unsafe" });
    write(dir, "session.json", "{");
    expect(captureSessionCheckpoint(dir)).toMatchObject({
      kind: "refused",
      code: "session_checkpoint_unsafe",
    });
  });

  it("refuses symbolic links anywhere in the session, even dangling ones", () => {
    const outside = path.join(tempDir(), "secret.txt");
    fs.writeFileSync(outside, "host file");
    const cases: Array<[string, (dir: string) => void]> = [
      ["a linked file", (dir) => fs.symlinkSync(outside, path.join(dir, "sessions/x.jsonl"))],
      [
        "a linked transcript",
        (dir) => {
          fs.rmSync(path.join(dir, T));
          fs.symlinkSync(outside, path.join(dir, T));
        },
      ],
      [
        "a linked root",
        (dir) => {
          fs.cpSync(path.join(dir, "sessions"), path.join(dir, "real"), { recursive: true });
          fs.rmSync(path.join(dir, "sessions"), { recursive: true });
          fs.symlinkSync(path.join(dir, "real"), path.join(dir, "sessions"));
        },
      ],
      [
        "a dangling root",
        (dir) => {
          fs.rmSync(path.join(dir, "sessions"), { recursive: true });
          fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "sessions"));
        },
      ],
      [
        "a linked session.json",
        (dir) => {
          fs.renameSync(path.join(dir, "session.json"), path.join(dir, "real.json"));
          fs.symlinkSync(path.join(dir, "real.json"), path.join(dir, "session.json"));
        },
      ],
    ];
    for (const [label, plant] of cases) {
      const dir = sessionDir();
      plant(dir);
      const captured = captureSessionCheckpoint(dir);
      expect(captured, label).toMatchObject({
        kind: "refused",
        code: "session_checkpoint_unsafe",
        message: expect.stringMatching(/is a symbolic link$/),
      });
    }
  });

  it("refuses a session directory that is a link, and anything that is not a file", () => {
    const target = sessionDir();
    const link = path.join(tempDir(), "pi");
    fs.symlinkSync(target, link);
    expect(captureSessionCheckpoint(link)).toEqual({
      kind: "refused",
      code: "session_checkpoint_unsafe",
      message: "The session directory is not a directory",
    });

    const dir = sessionDir();
    const fifo = path.join(dir, T);
    fs.rmSync(fifo);
    const { status } = spawnSync("mkfifo", [fifo]);
    expect(status).toBe(0);
    expect(captureSessionCheckpoint(dir)).toEqual({
      kind: "refused",
      code: "session_checkpoint_unsafe",
      message: `Session path ${T} is not a regular file`,
    });
  });

  it.each([
    ["a Google API key", `AIza${"Sy_b2C3d-4".repeat(3)}e5F6g`],
    ["an Anthropic API key", `sk-ant-api03-${"A1b2_C3d-".repeat(10)}`],
    ["a GitHub token", `ghp_${"a1B2c3D4e5".repeat(3)}a1B2c3`],
    ["a GitHub token", `ghs_${"Z".repeat(36)}`],
    ["a GitHub token", `gho_${"0".repeat(36)}`],
    ["a GitHub token", `ghu_${"x".repeat(36)}`],
    ["a GitHub token", `ghr_${"y".repeat(36)}`],
    ["a GitHub fine-grained token", `github_pat_${"A".repeat(22)}_${"b".repeat(59)}`],
    ["a GitHub token", `ghs_${"Q".repeat(40)}`],
    [
      "a GitHub Actions token",
      jwt({ iss: "https://token.actions.githubusercontent.com", sub: "repo:o/r:ref:main" }),
    ],
    ["a GitHub Actions token", jwt({ iss: "https://vstoken.actions.githubusercontent.com" })],
    ["a private key", "-----BEGIN RSA PRIVATE KEY-----"], // betterleaks:allow (fixture)
    ["a private key", "-----BEGIN OPENSSH PRIVATE KEY-----"], // betterleaks:allow (fixture)
    ["a private key", "-----BEGIN PRIVATE KEY-----"], // betterleaks:allow (fixture)
  ])("refuses a session holding %s", (kind, credential) => {
    const dir = sessionDir();
    write(dir, T, `${JSON.stringify({ text: `see ${credential} here` })}\n`);
    expect(captureSessionCheckpoint(dir)).toEqual({
      kind: "refused",
      code: "session_checkpoint_contains_credential",
      message: `Session file ${T} contains ${kind}`,
    });
  });

  it.each([
    ["a short example token", `ghp_${"a".repeat(25)}`],
    ["a token one character short", `ghp_${"a".repeat(35)}`],
    ["an unrecognized prefix", `ghx_${"a".repeat(36)}`],
    ["an Anthropic-looking key too short", `sk-ant-api03-${"a".repeat(19)}`],
    ["a Google-looking key too short", `AIza${"a".repeat(34)}`],
    ["two JWT-looking segments", `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvIn0`],
    ["jwt.io's example token", jwt({ sub: "1234567890", name: "John Doe", iat: 1516239022 })],
    ["a token from another issuer", jwt({ iss: "https://accounts.example.com" })],
    [
      "a token naming the issuer as a prefix",
      jwt({ iss: "https://token.actions.githubusercontent.com.evil" }),
    ],
    ["a token with no JSON payload", `eyJhbGciOiJIUzI1NiJ9.eyJub3QganNvbg.${"s".repeat(16)}`],
    ["a token whose issuer is not a string", jwt({ iss: 7 })],
    ["a public key", "-----BEGIN PUBLIC KEY-----"],
  ])("keeps a session holding only %s", (_label, text) => {
    const dir = sessionDir();
    write(dir, T, `${JSON.stringify({ text })}\n`);
    expect(captureSessionCheckpoint(dir).kind).toBe("archive");
  });

  it("finds a credential at the start of a line in the JSONL transcript", () => {
    const dir = sessionDir();
    const token = `ghp_${"a1B2c3D4e5".repeat(3)}a1B2c3`;
    write(dir, T, `${JSON.stringify({ content: `.env:\n${token}` })}\n`);
    expect(captureSessionCheckpoint(dir)).toMatchObject({
      kind: "refused",
      code: "session_checkpoint_contains_credential",
    });
  });

  it("looks only at the resumed session's files", () => {
    const dir = sessionDir();
    write(dir, `sessions/2026-12-16T00-00-00-000Z_${OTHER}.jsonl`, `ghs_${"Z".repeat(36)}`);
    write(dir, "settings.json", `ghs_${"Z".repeat(36)}`);
    expect(captureSessionCheckpoint(dir).kind).toBe("archive");
  });

  it("refuses a session over the raw size limit, and keeps one exactly at it", () => {
    expect(MAX_SESSION_RAW_BYTES).toBe(64 * 1024 * 1024);
    const dir = sessionDir();
    const selector = fs.statSync(path.join(dir, "session.json")).size;
    write(dir, T, Buffer.alloc(MAX_SESSION_RAW_BYTES - selector));
    expect(captureSessionCheckpoint(dir).kind).toBe("archive");
    write(dir, T, Buffer.alloc(MAX_SESSION_RAW_BYTES - selector + 1));
    expect(captureSessionCheckpoint(dir)).toEqual({
      kind: "refused",
      code: "session_checkpoint_too_large",
      // Whichever file is read last pushes it over
      message: expect.stringMatching(
        new RegExp(`^The session is over the ${MAX_SESSION_RAW_BYTES}-byte limit \\(at [^)]+\\)$`),
      ),
    });
  });

  it("refuses a session that does not compress under the checkpoint limit", () => {
    const dir = sessionDir();
    // Random bytes do not compress
    const noise = Buffer.alloc(MAX_SESSION_CHECKPOINT_BYTES);
    for (let i = 0; i < noise.length; i += 4)
      noise.writeUInt32LE((Math.random() * 2 ** 32) >>> 0, i);
    write(dir, T, noise);
    const captured = captureSessionCheckpoint(dir);
    expect(captured).toMatchObject({
      kind: "refused",
      code: "session_checkpoint_too_large",
      message: expect.stringMatching(
        new RegExp(
          `^The compressed session is \\d+ bytes, over the ${MAX_SESSION_CHECKPOINT_BYTES}-byte limit$`,
        ),
      ),
    });
  });

  it("keeps an archive exactly at the given limit and refuses one a byte over it", () => {
    const dir = sessionDir();
    const size = archiveOf(captureSessionCheckpoint(dir)).byteLength;
    expect(captureSessionCheckpoint(dir, size).kind).toBe("archive");
    expect(captureSessionCheckpoint(dir, size - 1)).toEqual({
      kind: "refused",
      code: "session_checkpoint_too_large",
      message: `The compressed session is ${size} bytes, over the ${size - 1}-byte limit`,
    });
  });

  it("reports a session it cannot read without refusing it", () => {
    const dir = sessionDir();
    const original = fs.openSync;
    const open = vi.spyOn(fs, "openSync").mockImplementation(((
      file: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      if (String(file).endsWith(".jsonl")) throw new Error("EACCES: permission denied");
      return original(file, flags, mode);
    }) as typeof fs.openSync);
    try {
      expect(captureSessionCheckpoint(dir)).toEqual({
        kind: "unreadable",
        message: "EACCES: permission denied",
      });
    } finally {
      open.mockRestore();
    }
  });

  it.each([
    [
      "a symbolic link",
      (file: string) => fs.symlinkSync("/etc/hostname", file),
      "is a symbolic link",
    ],
    [
      "a FIFO",
      (file: string) => expect(spawnSync("mkfifo", [file]).status).toBe(0),
      "is not a regular file",
    ],
  ])("refuses a file swapped for %s after it was walked", (_label, swap, reason) => {
    const dir = sessionDir();
    const target = path.join(dir, T);
    const original = fs.openSync;
    const open = vi.spyOn(fs, "openSync").mockImplementation(((
      file: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      if (String(file) === target) {
        fs.rmSync(target);
        swap(target);
      }
      return original(file, flags, mode);
    }) as typeof fs.openSync);
    try {
      expect(captureSessionCheckpoint(dir)).toEqual({
        kind: "refused",
        code: "session_checkpoint_unsafe",
        message: `Session path ${T} ${reason}`,
      });
    } finally {
      open.mockRestore();
    }
  });
});

describe("the session selector file", () => {
  it("names the session to resume, written whole, in a directory it creates", () => {
    const dir = path.join(tempDir(), "deep", "pi");
    writeSessionId(dir, ID);
    expect(readSessionId(dir)).toBe(ID);
    expect(fs.readFileSync(path.join(dir, "session.json"), "utf8")).toBe(`${SELECTOR}\n`);
    expect(fs.statSync(path.join(dir, "session.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    // Replaced, never written into: no temporary file is left behind
    writeSessionId(dir, OTHER);
    expect(readSessionId(dir)).toBe(OTHER);
    expect(fs.readdirSync(dir)).toEqual(["session.json"]);
  });

  it("refuses an id that is not a UUID, and reads none when there is no file", () => {
    const dir = path.join(tempDir(), "pi");
    expect(() => writeSessionId(dir, "../../x")).toThrow(
      "Refusing to save non-UUID Pi session ID: ../../x",
    );
    expect(readSessionId(dir)).toBeUndefined();
  });

  it("finds the session's file as Pi names it, and refuses two for one session", () => {
    const dir = sessionDir();
    expect(findSessionFile(dir, ID)).toBe(path.join(dir, T));
    expect(findSessionFile(dir, "11111111-2222-4333-8444-555555555555")).toBeUndefined();
    expect(findSessionFile(path.join(tempDir(), "none"), ID)).toBeUndefined();
    write(dir, `sessions/2026-12-18T00-00-00-000Z_${ID}.jsonl`, "{}");
    expect(() => findSessionFile(dir, ID)).toThrow(
      `Pi's session directory holds 2 files for session ${ID}`,
    );
  });
});

describe("restoring an archive", () => {
  it.each([
    ["an absolute path", "/etc/passwd"],
    ["a parent directory", `sessions/../../escape.jsonl`],
    ["a current-directory segment", `sessions/./x.jsonl`],
    ["an empty segment", `sessions//x.jsonl`],
    ["a backslash", `sessions/a\\b.jsonl`],
    ["a directory below the root", `sessions/a/b.jsonl`],
    ["a file Pi would not name a session", `sessions/x.txt`],
    ["a root of its own", `settings.json`],
    ["a directory that is not a session root", `projects/-w/x.jsonl`],
    ["a bare root", `sessions`],
  ])("refuses %s", (_label, name) => {
    const dir = path.join(tempDir(), "pi");
    expect(() => restoreSessionArchive(gzipSync(rawArchive([[name, "x"]])), dir)).toThrow(
      `Session checkpoint holds a stray path: ${name}`,
    );
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("refuses something that is not a checkpoint, or is cut short", () => {
    const dir = path.join(tempDir(), "pi");
    expect(() => restoreSessionArchive(gzipSync(rawArchive([], "other-format-v1\n")), dir)).toThrow(
      "Not a Pi session checkpoint",
    );
    expect(() =>
      restoreSessionArchive(gzipSync(rawArchive([], "claude-session-v1\n")), dir),
    ).toThrow("The stored checkpoint is a Claude Code session from before Pi");
    const whole = rawArchive([["session.json", "{}"]]);
    expect(() => restoreSessionArchive(gzipSync(whole.subarray(0, whole.length - 1)), dir)).toThrow(
      "Truncated session checkpoint",
    );
    expect(() =>
      restoreSessionArchive(gzipSync(Buffer.concat([whole, Buffer.alloc(7)])), dir),
    ).toThrow("Truncated session checkpoint");
    // A whole entry header with an empty name is read, and refused for its path
    expect(() =>
      restoreSessionArchive(gzipSync(Buffer.concat([whole, Buffer.alloc(8)])), dir),
    ).toThrow("Session checkpoint holds a stray path: ");
    expect(() => restoreSessionArchive(Buffer.from("not gzip"), dir)).toThrow();
  });

  it("expands at most the raw size limit plus 1 MiB of entry headers", () => {
    const dir = path.join(tempDir(), "pi");
    const header = rawArchive([["session.json", SELECTOR]]);
    const overhead = header.byteLength + 8 + T.length;
    const limit = MAX_SESSION_RAW_BYTES + 1024 * 1024;
    /** An archive that expands to `total` bytes: session.json and one file of zeros. */
    const fitting = (total: number) => {
      const raw = Buffer.concat([
        header,
        Buffer.alloc(8),
        Buffer.from(T),
        Buffer.alloc(total - overhead),
      ]);
      raw.writeUInt32BE(T.length, header.byteLength);
      raw.writeUInt32BE(total - overhead, header.byteLength + 4);
      return gzipSync(raw);
    };
    restoreSessionArchive(fitting(limit), dir);
    expect(fs.statSync(path.join(dir, T)).size).toBe(limit - overhead);
    expect(() => restoreSessionArchive(fitting(limit + 1), path.join(tempDir(), "c2"))).toThrow(
      RangeError,
    );
  });

  it("refuses an archive without a transcript of the session it names", () => {
    for (const entries of [
      [["session.json", SELECTOR]],
      [
        ["session.json", SELECTOR],
        [`sessions/t_${OTHER}.jsonl`, "{}"],
      ],
      [
        ["session.json", SELECTOR],
        [`sessions/x${ID}.jsonl`, "{}"],
      ],
      [
        ["session.json", SELECTOR],
        [T, "{}"],
        [`sessions/2026-12-18T00-00-00-000Z_${ID}.jsonl`, "{}"],
      ],
    ] as Array<Array<[string, string]>>) {
      expect(() =>
        restoreSessionArchive(gzipSync(rawArchive(entries)), path.join(tempDir(), "pi")),
      ).toThrow("Session checkpoint holds no single transcript of the session it names");
    }
    expect(() =>
      restoreSessionArchive(gzipSync(rawArchive([[T, "{}"]])), path.join(tempDir(), "pi")),
    ).toThrow("Session checkpoint holds no single transcript of the session it names");
  });

  it("refuses an archive whose session.json is not one the bridge wrote", () => {
    const dir = path.join(tempDir(), "pi");
    expect(() =>
      restoreSessionArchive(gzipSync(rawArchive([["session.json", '{"id":"x"}']])), dir),
    ).toThrow("Invalid Pi session.json");
  });

  it("never writes over a file already there", () => {
    const dir = sessionDir();
    const archive = archiveOf(captureSessionCheckpoint(dir));
    expect(() => restoreSessionArchive(archive, dir)).toThrow(/EEXIST/);
  });
});

describe("the checkpoint endpoint", () => {
  it("sits next to the runner socket, over HTTP(S)", () => {
    expect(sessionUrlFromWorkerWsUrl("wss://agent.example/ws/runner/12")).toBe(
      "https://agent.example/ws/runner/12/session",
    );
    expect(sessionUrlFromWorkerWsUrl("ws://127.0.0.1:8787/ws/runner/3//?runId=7")).toBe(
      "http://127.0.0.1:8787/ws/runner/3/session?runId=7",
    );
    expect(DEFAULT_PI_SESSION_DIR).toBe("/tmp/gh-aw/agent/pi-session");
  });
});

interface Call {
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

/** An endpoint answering each request with the next of `answers` (an Error is thrown instead). */
function endpoint(answers: Array<Response | Error>, attempts?: number) {
  const calls: Call[] = [];
  let tokens = 0;
  const ep: CheckpointEndpoint = {
    url: "https://agent.example/ws/runner/12/session",
    getOidcToken: async () => `token-${++tokens}`,
    attempts,
    retryDelayMs: 1,
    fetchFn: (async (_url: string, init: RequestInit) => {
      calls.push({
        method: String(init.method),
        headers: init.headers as Record<string, string>,
        body: init.body ? new Uint8Array(init.body as Uint8Array) : null,
      });
      const answer = answers.shift();
      if (!answer) throw new Error("no more answers");
      if (answer instanceof Error) throw answer;
      return answer;
    }) as typeof fetch,
  };
  return { ep, calls };
}

const ARCHIVE: CapturedCheckpoint = {
  kind: "archive",
  archive: Buffer.from([1, 2, 3]),
  sha256: sha256Hex(Buffer.from([1, 2, 3])),
};

describe("saving the checkpoint", () => {
  it("uploads the archive with its size and hash, each try with a fresh token", async () => {
    const { ep, calls } = endpoint([
      new Response(null, { status: 503 }),
      Response.json({ ok: true }),
    ]);
    expect(await saveSessionCheckpoint(ARCHIVE, ep)).toEqual({ status: "uploaded" });
    expect(calls).toEqual([
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/gzip",
          [SESSION_FORMAT_HEADER]: "pi-session-v1",
          [SESSION_SHA256_HEADER]: ARCHIVE.kind === "archive" ? ARCHIVE.sha256 : "",
          [SESSION_BYTES_HEADER]: "3",
          Authorization: "Bearer token-1",
        },
        body: new Uint8Array([1, 2, 3]),
      },
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ Authorization: "Bearer token-2" }),
      }),
    ]);
  });

  it("retries a conflict or a dropped connection, but gives up after three tries", async () => {
    const twice = endpoint([
      new Response(null, { status: 409 }),
      new TypeError("reset"),
      new Response(null, { status: 200 }),
    ]);
    expect(await saveSessionCheckpoint(ARCHIVE, twice.ep)).toEqual({ status: "uploaded" });
    expect(twice.calls).toHaveLength(3);

    const down = endpoint([
      new Response(null, { status: 500 }),
      new Response(null, { status: 502 }),
      new Response(null, { status: 503 }),
    ]);
    expect(await saveSessionCheckpoint(ARCHIVE, down.ep)).toEqual({
      status: "failed",
      code: "session_checkpoint_not_saved",
      message: "The Worker refused the session checkpoint (503)",
    });
    expect(down.calls).toHaveLength(3);

    const offline = endpoint([new TypeError("a"), new TypeError("b")], 2);
    expect(await saveSessionCheckpoint(ARCHIVE, offline.ep)).toEqual({
      status: "failed",
      code: "session_checkpoint_not_saved",
      message: "The session checkpoint could not be sent: b",
    });
  });

  it("waits longer before each retry", async () => {
    const { ep } = endpoint([
      new Response(null, { status: 500 }),
      new Response(null, { status: 500 }),
      new Response(null, { status: 200 }),
    ]);
    ep.retryDelayMs = 40;
    const started = Date.now();
    expect(await saveSessionCheckpoint(ARCHIVE, ep)).toEqual({ status: "uploaded" });
    // 40 ms, then 80 ms
    expect(Date.now() - started).toBeGreaterThanOrEqual(115);
  });

  it("gives up on a try that hangs, so the run's completion report is not held back", async () => {
    const hanging: CheckpointEndpoint = {
      url: "https://agent.example/ws/runner/12/session",
      getOidcToken: async () => "t",
      attempts: 1,
      attemptTimeoutMs: 20,
      fetchFn: ((_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error));
        })) as typeof fetch,
    };
    expect(await saveSessionCheckpoint(ARCHIVE, hanging)).toEqual({
      status: "failed",
      code: "session_checkpoint_not_saved",
      message: expect.stringMatching(/^The session checkpoint could not be sent: .*time/i),
    });
  });

  it("does not retry a refusal that will not change, such as a run no longer active", async () => {
    const { ep, calls } = endpoint([new Response(null, { status: 403 })]);
    expect(await saveSessionCheckpoint(ARCHIVE, ep)).toEqual({
      status: "failed",
      code: "session_checkpoint_not_saved",
      message: "The Worker refused the session checkpoint (403)",
    });
    expect(calls).toHaveLength(1);
  });

  it("drops the stored checkpoint when the Worker finds the archive too large", async () => {
    const { ep, calls } = endpoint([
      new Response(null, { status: 413 }),
      new Response(null, { status: 204 }),
    ]);
    expect(await saveSessionCheckpoint(ARCHIVE, ep)).toEqual({
      status: "failed",
      code: "session_checkpoint_too_large",
      message:
        "The Worker refused the session checkpoint as too large; the next run starts a new session",
    });
    expect(calls.map((c) => [c.method, c.headers.Authorization])).toEqual([
      ["PUT", "Bearer token-1"],
      ["DELETE", "Bearer token-2"],
    ]);
  });

  it("keeps the stored checkpoint for a session it refused to keep, sending nothing", async () => {
    for (const code of [
      "session_checkpoint_contains_credential",
      "session_checkpoint_unsafe",
      "session_checkpoint_incomplete",
    ] as const) {
      const none = endpoint([]);
      expect(
        await saveSessionCheckpoint({ kind: "refused", code, message: "Why" }, none.ep),
      ).toEqual({ status: "failed", code, message: "Why; the stored checkpoint is kept" });
      expect(none.calls).toEqual([]);
    }
  });

  it("drops the stored checkpoint for a session too large to ever fit, and says if that failed", async () => {
    const refused: CapturedCheckpoint = {
      kind: "refused",
      code: "session_checkpoint_too_large",
      message: "The session is over the limit",
    };
    const ok = endpoint([new Response(null, { status: 204 })]);
    expect(await saveSessionCheckpoint(refused, ok.ep)).toEqual({
      status: "failed",
      code: "session_checkpoint_too_large",
      message: "The session is over the limit; the next run starts a new session",
    });
    expect(ok.calls.map((c) => c.method)).toEqual(["DELETE"]);

    const failing = endpoint([new Response(null, { status: 403 })]);
    expect(await saveSessionCheckpoint(refused, failing.ep)).toMatchObject({
      message: "The session is over the limit; dropping the stored checkpoint failed (403)",
    });
  });

  it("sends nothing when there is no session, or reports one it could not read", async () => {
    const none = endpoint([]);
    expect(await saveSessionCheckpoint({ kind: "none" }, none.ep)).toEqual({ status: "none" });
    expect(await saveSessionCheckpoint({ kind: "unreadable", message: "EACCES" }, none.ep)).toEqual(
      {
        status: "failed",
        code: "session_checkpoint_not_saved",
        message: "The session could not be read: EACCES",
      },
    );
    expect(none.calls).toEqual([]);
  });
});

describe("restoring the checkpoint", () => {
  function served(archive: Uint8Array, headers: Record<string, string> = {}) {
    return new Response(new Uint8Array(archive), {
      status: 200,
      headers: {
        [SESSION_SHA256_HEADER]: sha256Hex(archive),
        [SESSION_BYTES_HEADER]: String(archive.byteLength),
        ...headers,
      },
    });
  }

  it("restores the conversation's session for the bridge to resume", async () => {
    const archive = archiveOf(captureSessionCheckpoint(sessionDir()));
    const target = path.join(tempDir(), "pi");
    const { ep, calls } = endpoint([new Response(null, { status: 500 }), served(archive)]);
    await expect(restoreSessionCheckpoint(target, ep)).resolves.toBe("restored");
    expect(readSessionId(target)).toBe(ID);
    expect(calls.map((c) => [c.method, c.headers.Authorization])).toEqual([
      ["GET", "Bearer token-1"],
      ["GET", "Bearer token-2"],
    ]);
  });

  it("drops a Claude Code checkpoint from before Pi and lets Pi start a new session", async () => {
    const legacy = gzipSync(rawArchive([["session.json", "{}"]], "claude-session-v1\n"));
    const target = path.join(tempDir(), "pi");
    const { ep, calls } = endpoint([served(legacy), new Response(null, { status: 204 })]);
    await expect(restoreSessionCheckpoint(target, ep)).resolves.toBe("legacy");
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    expect(fs.existsSync(target)).toBe(false);
    // A failed drop does not fail the run either: the Worker serves none of these anyway
    const failing = endpoint([served(legacy), new Response(null, { status: 403 })]);
    await expect(restoreSessionCheckpoint(target, failing.ep)).resolves.toBe("legacy");
  });

  it("leaves the directory alone when the conversation has no checkpoint", async () => {
    const target = path.join(tempDir(), "pi");
    const { ep } = endpoint([new Response(null, { status: 204 })]);
    await expect(restoreSessionCheckpoint(target, ep)).resolves.toBe("none");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("fails when a checkpoint exists but cannot be had", async () => {
    const target = path.join(tempDir(), "pi");
    // 403 is retried (the Worker may not have attached the run yet), then taken as final
    const refused = endpoint([403, 403, 403].map((status) => new Response(null, { status })));
    await expect(restoreSessionCheckpoint(target, refused.ep)).rejects.toThrow(
      "The Worker did not return the session checkpoint (403)",
    );
    expect(refused.calls).toHaveLength(3);
    const late = endpoint([
      new Response(null, { status: 403 }),
      new Response(null, { status: 204 }),
    ]);
    await expect(restoreSessionCheckpoint(target, late.ep)).resolves.toBe("none");
    await expect(
      restoreSessionCheckpoint(target, endpoint([new Response(null, { status: 404 })]).ep),
    ).rejects.toThrow("The Worker did not return the session checkpoint (404)");
    await expect(
      restoreSessionCheckpoint(
        target,
        endpoint([
          new Response(null, { status: 503 }),
          new Response(null, { status: 503 }),
          new Response(null, { status: 503 }),
        ]).ep,
      ),
    ).rejects.toThrow("The Worker did not return the session checkpoint (503)");
    await expect(
      restoreSessionCheckpoint(
        target,
        endpoint([new TypeError("down"), new TypeError("down"), new TypeError("still down")]).ep,
      ),
    ).rejects.toThrow("still down");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("fails without dropping a good checkpoint when this runner cannot write it", async () => {
    const dir = sessionDir();
    const archive = archiveOf(captureSessionCheckpoint(dir));
    // The session is already there: writing over it is refused
    const { ep, calls } = endpoint([served(archive)]);
    await expect(restoreSessionCheckpoint(dir, ep)).rejects.toThrow(/EEXIST/);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("fetches a checkpoint damaged on the way once more, and restores it if it arrives whole", async () => {
    const archive = archiveOf(captureSessionCheckpoint(sessionDir()));
    const target = path.join(tempDir(), "pi");
    const { ep, calls } = endpoint([
      served(archive, { [SESSION_BYTES_HEADER]: String(archive.byteLength + 1) }),
      served(archive),
    ]);
    await expect(restoreSessionCheckpoint(target, ep)).resolves.toBe("restored");
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(readSessionId(target)).toBe(ID);
  });

  it("drops a checkpoint damaged twice, so the next run starts afresh", async () => {
    const archive = archiveOf(captureSessionCheckpoint(sessionDir()));
    const target = path.join(tempDir(), "pi");
    for (const damaged of [
      () => served(archive, { [SESSION_BYTES_HEADER]: String(archive.byteLength + 1) }),
      () => served(archive, { [SESSION_SHA256_HEADER]: "0".repeat(64) }),
    ]) {
      const { ep, calls } = endpoint([damaged(), damaged(), new Response(null, { status: 204 })]);
      await expect(restoreSessionCheckpoint(target, ep)).rejects.toThrow(
        "The session checkpoint arrived damaged twice (size or SHA-256 mismatch); dropped it, so the next run starts a new session",
      );
      expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "DELETE"]);
    }
    expect(fs.existsSync(target)).toBe(false);
  });

  it("drops a checkpoint that arrives whole but cannot be restored, and says if that failed too", async () => {
    const bad = gzipSync(rawArchive([["settings.json", "{}"]]));
    const target = path.join(tempDir(), "pi");
    await expect(
      restoreSessionCheckpoint(
        target,
        endpoint([served(bad), new Response(null, { status: 204 })]).ep,
      ),
    ).rejects.toMatchObject({
      message:
        "Session checkpoint holds a stray path: settings.json; dropped it, so the next run starts a new session",
      cause: new Error("Session checkpoint holds a stray path: settings.json"),
    });
    await expect(
      restoreSessionCheckpoint(
        target,
        endpoint([served(bad), new Response(null, { status: 403 })]).ep,
      ),
    ).rejects.toThrow(
      "Session checkpoint holds a stray path: settings.json; dropping it failed too",
    );
    await expect(
      restoreSessionCheckpoint(
        target,
        endpoint([served(bad), new TypeError("a"), new TypeError("b"), new TypeError("c")]).ep,
      ),
    ).rejects.toThrow("dropping it failed too");
  });
});
