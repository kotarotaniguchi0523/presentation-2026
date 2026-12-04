// Where the Worker lives and the audience it accepts. cloudflare.config.ts builds the Worker from
// these, and infra/ registers the same audience as the OIDC_AUDIENCE Actions variable that the
// relay and the session restore request their tokens with. Two copies would drift apart silently;
// tools/agent-deploy.mjs checks the deployed pair, this keeps the declared pair in step.

export const WORKER_NAMES = {
  production: "gh-aw-generative-agent",
  staging: "gh-aw-generative-agent-staging",
} as const;

export type WorkerMode = keyof typeof WORKER_NAMES;

/** The audience a Worker accepts unless OIDC_AUDIENCE overrides it. It need not resolve. */
export const defaultOidcAudience = (mode: WorkerMode): string =>
  `https://${WORKER_NAMES[mode]}.workers.dev`;
