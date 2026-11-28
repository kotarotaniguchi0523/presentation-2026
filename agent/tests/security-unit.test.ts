import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { redactSensitiveText } from "../runner/redact";
import { byteLengthUtf8, createInitialPersistence, makeConversationId } from "../src/protocol";
import { createUiJsxSplitter } from "../src/slides/fence-splitter";
import {
  AuthError,
  JwksCache,
  extractAccessJwtFromRequest,
  extractBearerToken,
  verifyCloudflareAccessJwt,
  verifyGitHubOidcJwt,
} from "../src/worker/auth";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function jsonBase64Url(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function signRs256(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const input = `${jsonBase64Url(header)}.${jsonBase64Url(payload)}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(input)),
  );
  return `${input}.${toBase64Url(sig)}`;
}

async function expectAuthError(
  promise: Promise<unknown>,
  code: string,
  status = 401,
  messagePart?: string,
): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected AuthError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(AuthError);
    const ae = err as AuthError;
    expect(ae.name).toBe("AuthError");
    expect(ae.code).toBe(code);
    expect(ae.status).toBe(status);
    if (messagePart) {
      expect(ae.message).toContain(messagePart);
    }
  }
}

describe("Security & Protocol Unit Tests", () => {
  it("redacts every supported secret pattern, multiple occurrences, and extraSecrets >= 8 chars", () => {
    const ghp = ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_");
    const gho = ["gho", "0123456789abcdefghijkl"].join("_");
    const pat = ["github", "pat", "11ABCDEFGHIJKLMNOPQRSTUV"].join("_");
    const ant = ["sk", "ant", "api03-abcdefghijklmnopqr"].join("-");
    const oai = ["sk", "ABCDEFGHIJKLMNOPQRSTUVWXYZ12"].join("-");
    const aws = ["AKIA", "0123456789ABCDEF"].join("");
    const pemBegin = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const pemEnd = ["-----END", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const pem = [pemBegin, "MIIEowIBAAKCAQEAtest", pemEnd].join("\n");
    const bearer = `bearer ${"a".repeat(24)}`;
    const bearerMultiSpace = `Bearer   ${"b".repeat(22)}`;
    const jwt = [`eyJhbGciOiJSUzI1NiJ9`, `eyJzdWIiOiIxMjM0NTY3OCJ9`, "c2lnbmF0dXJlMTIzNDU"].join(
      ".",
    );

    expect(redactSensitiveText(`a=${ghp} b=${gho}`)).toBe("a=[REDACTED] b=[REDACTED]");
    expect(redactSensitiveText(`pat=${pat} pat2=${pat}`)).toBe("pat=[REDACTED] pat2=[REDACTED]");
    expect(redactSensitiveText(`ant=${ant} ant2=${ant}`)).toBe("ant=[REDACTED] ant2=[REDACTED]");
    expect(redactSensitiveText(`oai=${oai} oai2=${oai}`)).toBe("oai=[REDACTED] oai2=[REDACTED]");
    expect(redactSensitiveText(`aws=${aws} aws2=${aws}`)).toBe("aws=[REDACTED] aws2=[REDACTED]");
    expect(redactSensitiveText(`key:\n${pem}\nend\n${pem}`)).toBe(
      "key:\n[REDACTED]\nend\n[REDACTED]",
    );
    expect(redactSensitiveText(`auth: ${bearer} and ${bearer.toUpperCase()}`)).toBe(
      "auth: [REDACTED] and [REDACTED]",
    );
    expect(redactSensitiveText(`multi: ${bearerMultiSpace}`)).toBe("multi: [REDACTED]");
    expect(redactSensitiveText(`jwt=${jwt} jwt2=${jwt}`)).toBe("jwt=[REDACTED] jwt2=[REDACTED]");

    // Non-matching strings remain untouched (boundary checks & default extraSecrets=[])
    expect(redactSensitiveText("ghx_1234567890123456789012345")).toBe(
      "ghx_1234567890123456789012345",
    );
    expect(redactSensitiveText("ghp_short")).toBe("ghp_short");
    expect(redactSensitiveText("normal text with Bearer short")).toBe(
      "normal text with Bearer short",
    );
    expect(redactSensitiveText("Stryker was here!")).toBe("Stryker was here!");

    // Explicit extraSecrets: >= 8 chars redacted, < 8 chars ignored
    expect(
      redactSensitiveText("val=mysecret12 and mysecret12 plus short7", ["mysecret12", "short7"]),
    ).toBe("val=[REDACTED] and [REDACTED] plus short7");
    expect(redactSensitiveText("exact8=12345678", ["12345678"])).toBe("exact8=[REDACTED]");
    expect(redactSensitiveText("seven=1234567", ["1234567", ""])).toBe("seven=1234567");
  });

  it("validates conversation IDs, initializes persistence state, and measures UTF-8 byte lengths", () => {
    expect(makeConversationId("123456", 42)).toBe("123456:42");
    expect(makeConversationId("repo_1-a.b", 1)).toBe("repo_1-a.b:1");
    expect(() => makeConversationId("", 1)).toThrow();
    expect(() => makeConversationId("bad/repo", 1)).toThrow();
    expect(() => makeConversationId("repo-1", 0)).toThrow();
    expect(() => makeConversationId("repo-1", -5)).toThrow();
    expect(() => makeConversationId("repo-1", 1.5)).toThrow();

    expect(createInitialPersistence()).toEqual({
      sessionSaved: "unknown",
      artifactSaved: "unknown",
      artifactUrl: null,
      artifactId: null,
      artifactChecksum: null,
      sourceArtifactUrl: null,
    });

    expect(byteLengthUtf8("abc")).toBe(3);
    expect(byteLengthUtf8("あ")).toBe(3);
  });
});

describe("UiJsxSplitter Unit Tests", () => {
  function runSplitter(chunks: string[]) {
    const events: string[] = [];
    const textChunks: string[] = [];
    const uiChunks: string[] = [];
    const opens: number[] = [];
    const closes: boolean[] = [];

    const splitter = createUiJsxSplitter({
      onText(t) {
        events.push(`text:${t}`);
        textChunks.push(t);
      },
      onUiOpen(idx) {
        events.push(`open:${idx}`);
        opens.push(idx);
      },
      onUiDelta(t) {
        events.push(`ui:${t}`);
        uiChunks.push(t);
      },
      onUiClose(terminated) {
        events.push(`close:${terminated}`);
        closes.push(terminated);
      },
    });

    for (const c of chunks) {
      splitter.write(c);
    }
    splitter.end();
    return {
      events,
      text: textChunks.join(""),
      ui: uiChunks.join(""),
      opens,
      closes,
      splitter,
    };
  }

  it("enforces CommonMark 0-3 space indents, trailing spaces/tabs, and fence lengths", () => {
    // 3 leading spaces opens & closes ui+jsx; 4 leading spaces does NOT open or close
    const res = runSplitter([
      "   ```` \tui+jsx \t\n",
      "    ````\n",
      "``` \t\n",
      "<Slide>A</Slide>\n",
      "   ```` \t \n",
      "    ```ui+jsx\n",
      "not-ui\n",
      "```ui+jsx extra\n",
      "regular-fence\n",
      "```x\n",
      "   ``` \t\n",
      "x```ui+jsx\n",
      "after",
    ]);

    expect(res.opens).toEqual([0]);
    expect(res.closes).toEqual([true]);
    expect(res.ui).toBe("    ````\n``` \t\n<Slide>A</Slide>\n");
    expect(res.text).toContain("    ```ui+jsx\nnot-ui\n");
    expect(res.text).toContain("```ui+jsx extra\nregular-fence\n```x\n   ``` \t\n");
    expect(res.text).toContain("x```ui+jsx\nafter");
  });

  it("streams eagerly once a partial line cannot be a fence and holds back ambiguous prefixes", () => {
    const textEvents: string[] = [];
    const uiEvents: string[] = [];
    const opens: number[] = [];
    const closes: boolean[] = [];

    const splitter = createUiJsxSplitter({
      onText: (t) => textEvents.push(t),
      onUiOpen: (i) => opens.push(i),
      onUiDelta: (t) => uiEvents.push(t),
      onUiClose: (t) => closes.push(t),
    });

    // Empty chunk is ignored
    splitter.write("");

    // Markdown mode: ambiguous "  ``" is held, "a" flushes eagerly, then "b" streams directly
    splitter.write("  ``");
    expect(textEvents).toEqual([]);
    splitter.write("a");
    expect(textEvents).toEqual(["  ``a"]);
    splitter.write("b");
    expect(textEvents).toEqual(["  ``a", "b"]);
    splitter.write("\n");
    expect(textEvents).toEqual(["  ``a", "b", "\n"]);

    // 4 spaces in markdown mode flushes immediately (cannot be fence)
    splitter.write("    ");
    expect(textEvents.at(-1)).toBe("    ");
    splitter.write("code\n");
    expect(textEvents.slice(-2)).toEqual(["code", "\n"]);

    // Enter regular markdown fence and test eager streaming inside markdown-fence
    splitter.write("   ```\n");
    splitter.write("  ``");
    const countBefore = textEvents.length;
    splitter.write("z");
    expect(textEvents.length).toBe(countBefore + 1);
    expect(textEvents.at(-1)).toBe("  ``z");
    splitter.write("w");
    expect(textEvents.at(-1)).toBe("w");
    splitter.write("\n");
    expect(textEvents.at(-1)).toBe("\n");
    // 4-space indented closing candidate flushes immediately inside markdown-fence
    splitter.write("    ```\n");
    // Real closing fence with tabs closes markdown-fence
    splitter.write("   ```\t \n");

    // Open UI block #0 and verify eager streaming inside ui mode
    splitter.write("```ui+jsx\n");
    expect(opens).toEqual([0]);
    splitter.write("  ``` \t");
    expect(uiEvents).toEqual([]); // still could be closing fence!
    splitter.write("x");
    expect(uiEvents).toEqual(["  ``` \tx"]); // disambiguated -> flushed eagerly!
    splitter.write("y");
    expect(uiEvents).toEqual(["  ``` \tx", "y"]); // lineFlushed path
    splitter.write("\n");
    expect(uiEvents).toEqual(["  ``` \tx", "y", "\n"]);
    // Line with 4 leading spaces inside UI flushes immediately
    splitter.write("    <p/>\n");
    expect(uiEvents.slice(-2)).toEqual(["    <p/>", "\n"]);
    // Close UI block #0
    splitter.write("``` \t\n");
    expect(closes).toEqual([true]);

    // Open UI block #1 (verifies blockCount increments) and leave unterminated with buffered prefix at EOF
    splitter.write("```ui+jsx\n");
    expect(opens).toEqual([0, 1]);
    splitter.write("  ``");
    expect(uiEvents.at(-1)).toBe("\n");
    splitter.end();
    expect(uiEvents.at(-1)).toBe("  ``");
    expect(closes).toEqual([true, false]);

    // Second end() and write() after end() are no-ops
    const uiLen = uiEvents.length;
    const textLen = textEvents.length;
    splitter.end();
    splitter.write("ignored\n```ui+jsx\n");
    expect(uiEvents.length).toBe(uiLen);
    expect(textEvents.length).toBe(textLen);
    expect(opens).toEqual([0, 1]);
    expect(closes).toEqual([true, false]);
  });

  it("flushes trailing EOF lines cleanly across markdown, markdown-fence, and ui modes", () => {
    // Buffered fence prefix at EOF in markdown mode
    const md = runSplitter(["``"]);
    expect(md.text).toBe("``");

    // Closing fence at EOF without trailing newline in ui mode closes cleanly with terminated=true
    const uiClosedAtEof = runSplitter(["```ui+jsx\n<Deck />\n```"]);
    expect(uiClosedAtEof.ui).toBe("<Deck />\n");
    expect(uiClosedAtEof.closes).toEqual([true]);

    // Already-flushed partial line at EOF in ui mode does not emit an extra newline
    const uiFlushedAtEof = runSplitter(["```ui+jsx\n<Deck />"]);
    expect(uiFlushedAtEof.ui).toBe("<Deck />");
    expect(uiFlushedAtEof.closes).toEqual([false]);

    // Buffered fence prefix at EOF in markdown-fence mode
    const fenceEof = runSplitter(["```ts\n  ``"]);
    expect(fenceEof.text).toBe("```ts\n  ``");

    // Flushed line at EOF in markdown-fence mode
    const fenceFlushedEof = runSplitter(["```ts\nconst x = 1;"]);
    expect(fenceFlushedEof.text).toBe("```ts\nconst x = 1;");
  });
});

describe("Worker Auth Unit Tests", () => {
  let keyPair!: CryptoKeyPair;
  let publicJwk!: JsonWebKey & { kid: string; alg: string; use: string };

  beforeAll(async () => {
    keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const exported = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    publicJwk = { ...exported, kid: "unit-kid-1", alg: "RS256", use: "sig" };
  });

  it("extracts Cloudflare Access JWTs from headers and cookies and Bearer tokens safely", () => {
    expect(
      extractAccessJwtFromRequest(
        new Request("https://example.com", {
          headers: { "Cf-Access-Jwt-Assertion": "  header.jwt.tok  " },
        }),
      ),
    ).toBe("header.jwt.tok");

    expect(
      extractAccessJwtFromRequest(
        new Request("https://example.com", {
          headers: {
            "Cf-Access-Jwt-Assertion": "   ",
            Cookie: "other=1; CF_Authorization=  cookie.jwt.tok  ; tail=2",
          },
        }),
      ),
    ).toBe("cookie.jwt.tok");

    expect(
      extractAccessJwtFromRequest(
        new Request("https://example.com", {
          headers: { Cookie: "other=1; CF_Authorization=   " },
        }),
      ),
    ).toBeNull();

    expect(extractAccessJwtFromRequest(new Request("https://example.com"))).toBeNull();

    expect(
      extractBearerToken(
        new Request("https://example.com", { headers: { Authorization: "  bearer   abc.def  " } }),
      ),
    ).toBe("abc.def");
    expect(
      extractBearerToken(
        new Request("https://example.com", { headers: { Authorization: "Basic abc" } }),
      ),
    ).toBeNull();
    expect(
      extractBearerToken(
        new Request("https://example.com", { headers: { Authorization: "prefix Bearer abc" } }),
      ),
    ).toBeNull();
    expect(
      extractBearerToken(
        new Request("https://example.com", { headers: { Authorization: "Bearer    " } }),
      ),
    ).toBeNull();
    expect(extractBearerToken(new Request("https://example.com"))).toBeNull();
  });

  it("reuses the jose JWKS resolver per URL, refetches after TTL, and maps JWKS failures to 503", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const cfg = {
      audience: "aud-cache",
      centralRepoId: "999",
      expectedWorkflowRef: "org/repo/.github/workflows/agent.lock.yml@refs/heads/main",
      jwksUrl: "https://jwks.test/keys",
    };
    const token = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      {
        iss: "https://token.actions.githubusercontent.com",
        aud: cfg.audience,
        exp: nowSec + 300,
        sub: "repo:org/repo",
        repository_id: "999",
        workflow_ref: cfg.expectedWorkflowRef,
        run_id: "7",
        run_attempt: "1",
      },
    );

    const calls: string[] = [];
    const nowSpy = vi.spyOn(Date, "now");
    let nowMs = nowSec * 1000;
    nowSpy.mockImplementation(() => nowMs);
    try {
      const cache = new JwksCache(async (input) => {
        calls.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return new Response(JSON.stringify({ keys: [{ kty: "EC", kid: "ec-kid" }, publicJwk] }), {
          status: 200,
        });
      }, 60_000);

      await verifyGitHubOidcJwt(token, cfg, cache, nowSec);
      await verifyGitHubOidcJwt(token, cfg, cache, nowSec);
      expect(calls).toEqual(["https://jwks.test/keys"]);

      nowMs += 60_000;
      await verifyGitHubOidcJwt(token, cfg, cache, nowSec);
      expect(calls.length).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }

    await expectAuthError(
      verifyGitHubOidcJwt(
        token,
        cfg,
        new JwksCache(async () => new Response("err", { status: 502 })),
        nowSec,
      ),
      "jwks_fetch_failed",
      503,
    );
    await expectAuthError(
      verifyGitHubOidcJwt(
        token,
        cfg,
        new JwksCache(
          async () => new Response(JSON.stringify({ keys: "not-array" }), { status: 200 }),
        ),
        nowSec,
      ),
      "jwks_invalid",
      503,
    );
  });

  it("verifies Cloudflare Access JWTs and rejects all malformed, expired, nbf, issuer, audience, and key errors", async () => {
    let serveKey = true;
    const fetchCalls: string[] = [];
    const jwksCache = new JwksCache(async (input: RequestInfo | URL) => {
      fetchCalls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return new Response(JSON.stringify({ keys: serveKey ? [publicJwk] : [] }), { status: 200 });
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const validConfig = {
      teamDomain: "https://my-team.cloudflareaccess.com///",
      audience: "aud-1",
    };

    // Missing config -> 500
    await expectAuthError(
      verifyCloudflareAccessJwt("a.b.c", { teamDomain: "", audience: "aud-1" }, jwksCache, nowSec),
      "access_not_configured",
      500,
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(
        "a.b.c",
        { teamDomain: "t.example", audience: "" },
        jwksCache,
        nowSec,
      ),
      "access_not_configured",
      500,
    );

    // Malformed JWT segments & invalid JSON/base64
    await expectAuthError(
      verifyCloudflareAccessJwt("only.two", validConfig, jwksCache, nowSec),
      "malformed_jwt",
      401,
      "Invalid Compact JWS",
    );
    await expectAuthError(
      verifyCloudflareAccessJwt("!!!.@@@.###", validConfig, jwksCache, nowSec),
      "malformed_jwt",
      401,
    );

    // Unsupported header
    const badAlg = await signRs256(
      keyPair.privateKey,
      { alg: "HS256", kid: "unit-kid-1" },
      { sub: "u" },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(badAlg, validConfig, jwksCache, nowSec),
      "unsupported_jwt_header",
      401,
      "RS256",
    );

    // Unknown signing key triggers forceRefresh then throws unknown_signing_key
    serveKey = false;
    const unknownKeyTok = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "missing-kid" },
      { iss: "https://my-team.cloudflareaccess.com", aud: "aud-1", sub: "u", exp: nowSec + 300 },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(unknownKeyTok, validConfig, jwksCache, nowSec),
      "unknown_signing_key",
      401,
      "Unknown JWKS",
    );
    expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
    serveKey = true;

    // Valid token with http:// domain normalization, string aud, no email (falls back to sub), default nowSec
    const validTok = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      {
        iss: "https://my-team.cloudflareaccess.com",
        aud: "aud-1",
        sub: "sub-only-user",
        exp: nowSec + 300,
        nbf: nowSec + 30, // exact skew boundary: nowSec + 30 === nbf -> valid!
      },
    );
    const id1 = await verifyCloudflareAccessJwt(
      validTok,
      { teamDomain: "http://my-team.cloudflareaccess.com/", audience: "aud-1" },
      jwksCache,
      nowSec,
    );
    expect(id1).toEqual({ email: "sub-only-user", sub: "sub-only-user", exp: nowSec + 300 });

    // Default nowSec works too (nbf in past)
    const defaultNowTok = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      {
        iss: "https://my-team.cloudflareaccess.com",
        aud: ["other", "aud-1"],
        sub: "sub-2",
        email: "user@example.com",
        exp: nowSec + 300,
      },
    );
    const id2 = await verifyCloudflareAccessJwt(defaultNowTok, validConfig, jwksCache);
    expect(id2.email).toBe("user@example.com");

    // Signature tampering -> invalid_signature
    const parts = defaultNowTok.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -4)}AAAA`;
    await expectAuthError(
      verifyCloudflareAccessJwt(tampered, validConfig, jwksCache, nowSec),
      "invalid_signature",
      401,
      "signature verification failed",
    );

    // Invalid claims schema (missing sub)
    const missingSub = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      { iss: "https://my-team.cloudflareaccess.com", aud: "aud-1", exp: nowSec + 300 },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(missingSub, validConfig, jwksCache, nowSec),
      "invalid_access_claims",
    );

    // Issuer mismatch
    const wrongIss = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      { iss: "https://evil.example", aud: "aud-1", sub: "u", exp: nowSec + 300 },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(wrongIss, validConfig, jwksCache, nowSec),
      "invalid_issuer",
    );

    // Audience mismatch (string & array)
    const wrongAudStr = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      { iss: "https://my-team.cloudflareaccess.com", aud: "wrong", sub: "u", exp: nowSec + 300 },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(wrongAudStr, validConfig, jwksCache, nowSec),
      "invalid_audience",
    );
    const wrongAudArr = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      { iss: "https://my-team.cloudflareaccess.com", aud: ["wrong"], sub: "u", exp: nowSec + 300 },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(wrongAudArr, validConfig, jwksCache, nowSec),
      "invalid_audience",
    );

    // Time boundaries: exp + 29 valid, exp + 30 expired; nbf > nowSec + 30 not yet valid
    const expTok = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      { iss: "https://my-team.cloudflareaccess.com", aud: "aud-1", sub: "u", exp: 1000 },
    );
    await expect(
      verifyCloudflareAccessJwt(expTok, validConfig, jwksCache, 1029),
    ).resolves.toMatchObject({ sub: "u" });
    await expectAuthError(
      verifyCloudflareAccessJwt(expTok, validConfig, jwksCache, 1030),
      "token_expired",
      401,
      "expired",
    );

    const nbfTok = await signRs256(
      keyPair.privateKey,
      { alg: "RS256", kid: "unit-kid-1" },
      { iss: "https://my-team.cloudflareaccess.com", aud: "aud-1", sub: "u", exp: 2000, nbf: 1031 },
    );
    await expectAuthError(
      verifyCloudflareAccessJwt(nbfTok, validConfig, jwksCache, 1000),
      "token_not_yet_valid",
      401,
      "not valid yet",
    );
  });

  it("verifies GitHub OIDC JWTs and enforces config, numeric regex, issuer, audience, repo, and workflow claims", async () => {
    const jwksCache = new JwksCache(
      async () => new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 }),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const baseCfg = {
      audience: "https://agent.example/runner",
      centralRepoId: "999",
      expectedWorkflowRef: "org/repo/.github/workflows/agent.lock.yml@refs/heads/main",
    };

    // Missing config fields -> 500
    await expectAuthError(
      verifyGitHubOidcJwt("a.b.c", { ...baseCfg, audience: "" }, jwksCache, nowSec),
      "oidc_not_configured",
      500,
    );
    await expectAuthError(
      verifyGitHubOidcJwt("a.b.c", { ...baseCfg, centralRepoId: "" }, jwksCache, nowSec),
      "oidc_not_configured",
      500,
    );
    await expectAuthError(
      verifyGitHubOidcJwt("a.b.c", { ...baseCfg, expectedWorkflowRef: "" }, jwksCache, nowSec),
      "oidc_not_configured",
      500,
    );

    const makeOidc = (overrides: Record<string, unknown> = {}) =>
      signRs256(
        keyPair.privateKey,
        { alg: "RS256", kid: "unit-kid-1" },
        {
          iss: "https://token.actions.githubusercontent.com",
          aud: baseCfg.audience,
          exp: nowSec + 300,
          sub: "repo:org/repo:ref:refs/heads/main",
          repository_id: "999",
          workflow_ref: baseCfg.expectedWorkflowRef,
          run_id: "12345",
          run_attempt: "12",
          ...overrides,
        },
      );

    // Valid token (default nowSec + multi-digit run_id & run_attempt)
    const verified = await verifyGitHubOidcJwt(await makeOidc(), baseCfg, jwksCache);
    expect(verified).toEqual({
      repositoryId: "999",
      runId: 12345,
      attempt: 12,
      workflowRef: baseCfg.expectedWorkflowRef,
      sub: "repo:org/repo:ref:refs/heads/main",
      exp: nowSec + 300,
    });

    // Invalid run_id / run_attempt regex cases (leading zero, prefix, suffix, non-digits)
    for (const bad of ["0", "01", "a1", "1a", "1x2"]) {
      await expectAuthError(
        verifyGitHubOidcJwt(await makeOidc({ run_id: bad }), baseCfg, jwksCache, nowSec),
        "invalid_oidc_claims",
      );
      await expectAuthError(
        verifyGitHubOidcJwt(await makeOidc({ run_attempt: bad }), baseCfg, jwksCache, nowSec),
        "invalid_oidc_claims",
      );
    }

    // Issuer, audience, repository_id, workflow_ref mismatches
    await expectAuthError(
      verifyGitHubOidcJwt(
        await makeOidc({ iss: "https://evil.example" }),
        baseCfg,
        jwksCache,
        nowSec,
      ),
      "invalid_issuer",
    );
    await expectAuthError(
      verifyGitHubOidcJwt(
        await makeOidc({ aud: "https://wrong.example" }),
        baseCfg,
        jwksCache,
        nowSec,
      ),
      "invalid_audience",
    );
    await expectAuthError(
      verifyGitHubOidcJwt(await makeOidc({ repository_id: "888" }), baseCfg, jwksCache, nowSec),
      "repository_mismatch",
      403,
      "repository_id",
    );
    await expectAuthError(
      verifyGitHubOidcJwt(
        await makeOidc({ workflow_ref: "org/repo/.github/workflows/other.yml@refs/heads/main" }),
        baseCfg,
        jwksCache,
        nowSec,
      ),
      "workflow_mismatch",
      403,
      "workflow_ref",
    );
  });
});
