const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

/**
 * Redact recognized credentials and explicit secret values before transmitting
 * runner output toward Durable Objects / browser clients (Spec §5.3 & §9.1).
 */
export function redactSensitiveText(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

/**
 * Credentials a saved Pi session must not hold, by their issued shape (after gh-aw's
 * durable_files.cjs check): Google (Gemini) and Anthropic API keys, GitHub tokens, GitHub Actions'
 * own JSON Web Tokens (OIDC and runtime), and PEM private keys. Matched to the issued formats, not the looser
 * redaction patterns above, since a session refused for an example string in a file Pi read
 * keeps the older checkpoint for nothing. No word boundary in front: the session is JSONL, where a
 * token after a line break follows an escaped "\n".
 */
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["a Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["an Anthropic API key", /sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20}/],
  ["a GitHub token", /gh[pousr]_[A-Za-z0-9]{36}/],
  ["a GitHub fine-grained token", /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/],
  ["a private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
];

/** A JSON Web Token's header and payload; the payload is checked for who issued it. */
const JWT = /eyJ[A-Za-z0-9_-]+\.(eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{16}/g;

/**
 * Whether a JWT payload was issued by GitHub Actions (its OIDC and runtime tokens). Example tokens
 * in documentation, such as jwt.io's, name no such issuer.
 */
function isActionsToken(payload: string): boolean {
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      iss?: unknown;
    };
    return typeof claims.iss === "string" && claims.iss.endsWith(".actions.githubusercontent.com");
  } catch {
    return false;
  }
}

/** What kind of credential `text` holds, if any. */
export function findCredential(text: string): string | undefined {
  const found = CREDENTIAL_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0];
  if (found) return found;
  for (const match of text.matchAll(JWT)) {
    if (isActionsToken(match[1]!)) return "a GitHub Actions token";
  }
  return undefined;
}
