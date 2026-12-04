import { parse as parseCookie } from "hono/utils/cookie";
import { createRemoteJWKSet, customFetch, errors as joseErrors, jwtVerify } from "jose";
import * as v from "valibot";
import { PositiveNumericStringSchema } from "../protocol";

export interface AccessAuthConfig {
  teamDomain: string;
  audience: string;
}

export interface AccessIdentity {
  email: string;
  sub: string;
  exp: number;
}

export interface GitHubOidcConfig {
  audience: string;
  centralRepoId: string;
  expectedWorkflowRef: string;
  jwksUrl?: string;
  issuer?: string;
}

export interface VerifiedRunnerClaims {
  repositoryId: string;
  runId: number;
  attempt: number;
  workflowRef: string;
  sub: string;
  exp: number;
}

export type AuthErrorStatus = 401 | 403 | 500 | 503;

export class AuthError extends Error {
  readonly code: string;
  readonly status: AuthErrorStatus;

  constructor(code: string, message: string, status: AuthErrorStatus = 401) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

const NonEmptyStringSchema = v.pipe(v.string(), v.minLength(1));

const AccessPayloadSchema = v.object({
  sub: NonEmptyStringSchema,
  exp: v.number(),
  email: v.optional(v.pipe(v.string(), v.email())),
});

const GitHubOidcPayloadSchema = v.object({
  sub: NonEmptyStringSchema,
  exp: v.number(),
  repository_id: NonEmptyStringSchema,
  workflow_ref: NonEmptyStringSchema,
  run_id: PositiveNumericStringSchema,
  run_attempt: PositiveNumericStringSchema,
});

export class JwksCache {
  private readonly resolvers = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
  private readonly ttlMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = fetch, ttlMs = 10 * 60 * 1000) {
    this.fetchFn = fetchFn;
    this.ttlMs = ttlMs;
  }

  getResolver(jwksUrl: string): ReturnType<typeof createRemoteJWKSet> {
    let resolver = this.resolvers.get(jwksUrl);
    if (!resolver) {
      resolver = createRemoteJWKSet(new URL(jwksUrl), {
        cacheMaxAge: this.ttlMs,
        cooldownDuration: 0,
        [customFetch]: async (url, options) => this.fetchFn(url, options),
      });
      this.resolvers.set(jwksUrl, resolver);
    }
    return resolver;
  }
}

function normalizeTeamIssuer(teamDomain: string): string {
  const trimmed = teamDomain.trim();
  const withScheme =
    trimmed.startsWith("https://") || trimmed.startsWith("http://")
      ? trimmed
      : `https://${trimmed}`;
  return `https://${new URL(withScheme).host}`;
}

function mapJoseError(err: unknown, label: string): AuthError {
  if (err instanceof AuthError) return err;
  if (err instanceof joseErrors.JWTExpired) {
    return new AuthError("token_expired", "JWT has expired");
  }
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    if (err.claim === "nbf") {
      return new AuthError("token_not_yet_valid", "JWT is not valid yet");
    }
    if (err.claim === "iss") {
      return new AuthError("invalid_issuer", `${label} issuer mismatch`);
    }
    if (err.claim === "aud") {
      return new AuthError("invalid_audience", `${label} audience mismatch`);
    }
  }
  if (err instanceof joseErrors.JWSSignatureVerificationFailed) {
    return new AuthError("invalid_signature", "JWT signature verification failed");
  }
  if (err instanceof joseErrors.JWKSNoMatchingKey) {
    return new AuthError("unknown_signing_key", "Unknown JWKS signing key");
  }
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid) {
    return new AuthError("jwks_invalid", err.message, 503);
  }
  if (err instanceof joseErrors.JOSEAlgNotAllowed) {
    return new AuthError("unsupported_jwt_header", "JWT must use RS256 with kid");
  }
  if (err instanceof joseErrors.JOSEError && err.message.includes("Expected 200 OK")) {
    return new AuthError("jwks_fetch_failed", err.message, 503);
  }
  return new AuthError("malformed_jwt", err instanceof Error ? err.message : "Invalid JWT");
}

async function verifyJwtWithJwks(
  token: string,
  options: {
    jwksUrl: string;
    issuer: string;
    audience: string;
    nowSec: number;
    label: string;
  },
  jwksCache: JwksCache,
): Promise<unknown> {
  try {
    const { payload, protectedHeader } = await jwtVerify(
      token,
      jwksCache.getResolver(options.jwksUrl),
      {
        algorithms: ["RS256"],
        issuer: options.issuer,
        audience: options.audience,
        currentDate: new Date(options.nowSec * 1000),
        clockTolerance: 30,
      },
    );
    if (!protectedHeader.kid) {
      throw new AuthError("unsupported_jwt_header", "JWT must use RS256 with kid");
    }
    return payload;
  } catch (err) {
    throw mapJoseError(err, options.label);
  }
}

export function extractAccessJwtFromRequest(request: Request): string | null {
  const header = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
  if (header) return header;

  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;
  return parseCookie(cookieHeader, "CF_Authorization").CF_Authorization?.trim() || null;
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization")?.trim();
  if (!auth || !auth.toLowerCase().startsWith("bearer")) return null;
  const rest = auth.slice("bearer".length);
  if (!rest || (rest[0] !== " " && rest[0] !== "\t")) return null;
  return rest.trim() || null;
}

/**
 * Verify Cloudflare Access JWT (Spec §11.1) using `jose` + Valibot.
 */
export async function verifyCloudflareAccessJwt(
  token: string,
  config: AccessAuthConfig,
  jwksCache: JwksCache,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<AccessIdentity> {
  if (!config.teamDomain.trim() || !config.audience.trim()) {
    throw new AuthError("access_not_configured", "Cloudflare Access configuration is missing", 500);
  }
  const expectedIssuer = normalizeTeamIssuer(config.teamDomain);
  const jwksUrl = `${expectedIssuer}/cdn-cgi/access/certs`;

  const rawPayload = await verifyJwtWithJwks(
    token,
    {
      jwksUrl,
      issuer: expectedIssuer,
      audience: config.audience,
      nowSec,
      label: "Cloudflare Access",
    },
    jwksCache,
  );
  const parsed = v.safeParse(AccessPayloadSchema, rawPayload);
  if (!parsed.success) {
    throw new AuthError("invalid_access_claims", "Missing required Cloudflare Access claims");
  }

  return {
    email: parsed.output.email ?? parsed.output.sub,
    sub: parsed.output.sub,
    exp: parsed.output.exp,
  };
}

/**
 * Verify GitHub Actions OIDC JWT (Spec §11.3) using `jose` + Valibot.
 */
export async function verifyGitHubOidcJwt(
  token: string,
  config: GitHubOidcConfig,
  jwksCache: JwksCache,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<VerifiedRunnerClaims> {
  if (
    !config.audience.trim() ||
    !config.centralRepoId.trim() ||
    !config.expectedWorkflowRef.trim()
  ) {
    throw new AuthError(
      "oidc_not_configured",
      "GitHub OIDC verification config is incomplete",
      500,
    );
  }
  const issuer = config.issuer ?? "https://token.actions.githubusercontent.com";
  const jwksUrl = config.jwksUrl ?? `${issuer}/.well-known/jwks`;

  const rawPayload = await verifyJwtWithJwks(
    token,
    {
      jwksUrl,
      issuer,
      audience: config.audience,
      nowSec,
      label: "GitHub OIDC",
    },
    jwksCache,
  );
  const parsed = v.safeParse(GitHubOidcPayloadSchema, rawPayload);
  if (!parsed.success) {
    throw new AuthError("invalid_oidc_claims", "Missing required GitHub OIDC claims");
  }

  const claims = parsed.output;
  if (claims.repository_id !== config.centralRepoId) {
    throw new AuthError(
      "repository_mismatch",
      "OIDC token repository_id does not match central repo",
      403,
    );
  }
  if (claims.workflow_ref !== config.expectedWorkflowRef) {
    throw new AuthError(
      "workflow_mismatch",
      "OIDC token workflow_ref does not match configured workflow",
      403,
    );
  }

  return {
    repositoryId: claims.repository_id,
    runId: claims.run_id,
    attempt: claims.run_attempt,
    workflowRef: claims.workflow_ref,
    sub: claims.sub,
    exp: claims.exp,
  };
}
