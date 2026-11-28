import { ORPCError, os } from "@orpc/server";
import * as v from "valibot";
import {
  MAX_INPUT_CHARS,
  RepoFullNameSchema,
  makeConversationId,
  type ChatRecord,
  type SessionState,
} from "../protocol";
import { compareSlideDecks } from "../slides/compare";
import { buildStaticSlideHtml } from "../slides/export-html";
import type { AccessIdentity } from "./auth";
import type { GitHubClient } from "./github";
import { suggestNextPrompts } from "./suggestions";

export interface WorkerEnv {
  CONVERSATION_SESSION: DurableObjectNamespace;
  ASSETS?: Fetcher;
  AI?: Ai;
  GITHUB_TOKEN: string;
  GITHUB_CENTRAL_REPO_ID: string;
  GITHUB_CENTRAL_OWNER: string;
  GITHUB_CENTRAL_REPO: string;
  GITHUB_WORKFLOW_FILE: string;
  GITHUB_WORKFLOW_REF: string;
  ALLOWED_TARGET_REPOS: string;
  OIDC_AUDIENCE: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}

export interface OrpcContext {
  env: WorkerEnv;
  user: AccessIdentity;
  requestUrl: string;
  getGitHub: (env: WorkerEnv) => GitHubClient;
}

const TargetReposArraySchema = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  v.maxLength(10),
);

const IssueNumberInputSchema = v.object({
  issueNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const CreateConversationInputSchema = v.object({
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS)),
  messageId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  targetRepos: v.optional(TargetReposArraySchema, () => []),
});

const ContinueConversationInputSchema = v.object({
  issueNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS)),
  messageId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  targetRepos: v.optional(TargetReposArraySchema),
});

const NextSuggestionsInputSchema = v.object({
  title: v.pipe(v.string(), v.maxLength(200)),
  lastPrompt: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  currentSlideHeading: v.optional(v.pipe(v.string(), v.maxLength(200))),
  slideCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const PromptCandidateSchema = v.object({
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(100)),
  prompt: v.pipe(v.string(), v.maxLength(MAX_INPUT_CHARS)),
  jsx: v.pipe(v.string(), v.maxLength(256 * 1024)),
});

const CompareDecksInputSchema = v.object({
  left: PromptCandidateSchema,
  right: PromptCandidateSchema,
});

export function parseAllowedRepos(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  for (const entry of raw?.split(",") ?? []) {
    const parsed = v.safeParse(RepoFullNameSchema, entry);
    if (parsed.success) set.add(parsed.output);
  }
  return set;
}

export function validateRequestedTargetRepos(
  requested: readonly string[],
  allowed: ReadonlySet<string>,
): { ok: true; normalized: string[] } | { ok: false; rejected: string[] } {
  const rejected: string[] = [];
  const normalized: string[] = [];
  for (const repo of requested) {
    const clean = repo.trim();
    if (!allowed.has(clean.toLowerCase())) {
      rejected.push(clean);
    } else if (!normalized.includes(clean)) {
      normalized.push(clean);
    }
  }
  if (rejected.length > 0) {
    return { ok: false, rejected };
  }
  return { ok: true, normalized };
}

function wsOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

export function getConversationStub(env: WorkerEnv, issueNumber: number): DurableObjectStub {
  const conversationId = makeConversationId(env.GITHUB_CENTRAL_REPO_ID, issueNumber);
  const id = env.CONVERSATION_SESSION.idFromName(conversationId);
  return env.CONVERSATION_SESSION.get(id);
}

async function reconcileIfRunnerOffline(
  ctx: Pick<OrpcContext, "env" | "getGitHub">,
  stub: DurableObjectStub,
  state: SessionState,
): Promise<SessionState> {
  if (!state.activeRun || state.runnerConnection === "online") {
    return state;
  }
  try {
    const gh = ctx.getGitHub(ctx.env);
    const runInfo = await gh.getWorkflowRun(state.activeRun.runId);
    if (runInfo.status === "completed") {
      const recRes = await stub.fetch("https://do.internal/internal/reconcile-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runId: state.activeRun.runId,
          attempt: state.activeRun.attempt,
          conclusion: runInfo.conclusion,
        }),
      });
      if (recRes.ok) {
        const recBody = (await recRes.json()) as { state?: SessionState };
        if (recBody.state) return recBody.state;
      }
    }
  } catch {
    // Do not fail state read if GitHub API is temporarily unreachable
  }
  return state;
}

const authed = os.$context<OrpcContext>();

export const appRouter = {
  config: {
    get: authed.handler(({ context }) => {
      const allowedTargetRepos = [...parseAllowedRepos(context.env.ALLOWED_TARGET_REPOS)];
      return {
        centralRepo: `${context.env.GITHUB_CENTRAL_OWNER}/${context.env.GITHUB_CENTRAL_REPO}`,
        allowedTargetRepos,
        user: context.user.email,
        workersAiEnabled: Boolean(context.env.AI),
      };
    }),
  },
  conversations: {
    list: authed.handler(async ({ context }) => {
      const gh = context.getGitHub(context.env);
      const conversations = await gh.listConversationIssues();
      return { conversations };
    }),

    create: authed.input(CreateConversationInputSchema).handler(async ({ input, context }) => {
      const allowed = parseAllowedRepos(context.env.ALLOWED_TARGET_REPOS);
      const repoCheck = validateRequestedTargetRepos(input.targetRepos, allowed);
      if (!repoCheck.ok) {
        throw new ORPCError("FORBIDDEN", {
          message: "One or more requested repositories are not in the server allowlist",
          data: { error: "disallowed_target_repos", rejected: repoCheck.rejected },
        });
      }

      const gh = context.getGitHub(context.env);
      const issue = await gh.createConversationIssue({
        title: input.title,
        targetRepos: repoCheck.normalized,
      });

      const stub = getConversationStub(context.env, issue.issueNumber);
      await stub.fetch("https://do.internal/internal/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryId: context.env.GITHUB_CENTRAL_REPO_ID,
          issueNumber: issue.issueNumber,
          issueUrl: issue.htmlUrl,
          title: issue.title,
          targetRepos: repoCheck.normalized,
        }),
      });

      const runRef = await gh.dispatchWorkflow({
        issueNumber: issue.issueNumber,
        prompt: input.prompt,
        targetRepos: repoCheck.normalized,
        workerWsUrl: `${wsOrigin(context.requestUrl)}/ws/runner/${issue.issueNumber}`,
      });

      const dispatchRes = await stub.fetch("https://do.internal/internal/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runRef,
          initialPromptMessageId: input.messageId,
          initialPromptText: input.prompt,
        }),
      });
      const dispatchBody = (await dispatchRes.json()) as { state?: SessionState };
      return { issue, state: dispatchBody.state };
    }),

    get: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const res = await stub.fetch("https://do.internal/internal/state");
      if (res.status === 404) {
        throw new ORPCError("NOT_FOUND", { message: "Conversation not found" });
      }
      const body = (await res.json()) as {
        state: SessionState;
        jsx: string;
        jsxFinalized: boolean;
        chatMessages: ChatRecord[];
      };
      const state = await reconcileIfRunnerOffline(context, stub, body.state);
      return { ...body, state };
    }),

    reconcile: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const res = await stub.fetch("https://do.internal/internal/state");
      if (!res.ok) {
        throw new ORPCError("NOT_FOUND", { message: "Conversation not found" });
      }
      const { state } = (await res.json()) as { state: SessionState };
      const nextState = await reconcileIfRunnerOffline(context, stub, state);
      return { state: nextState };
    }),

    continue: authed.input(ContinueConversationInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const stateRes = await stub.fetch("https://do.internal/internal/state");
      if (!stateRes.ok) {
        throw new ORPCError("NOT_FOUND", { message: "Conversation not found" });
      }
      const { state: rawState } = (await stateRes.json()) as { state: SessionState };
      const state = await reconcileIfRunnerOffline(context, stub, rawState);

      const targetRepos = input.targetRepos ?? state.targetRepos;
      const allowed = parseAllowedRepos(context.env.ALLOWED_TARGET_REPOS);
      const repoCheck = validateRequestedTargetRepos(targetRepos, allowed);
      if (!repoCheck.ok) {
        throw new ORPCError("FORBIDDEN", {
          message: "One or more requested repositories are not in the server allowlist",
          data: { error: "disallowed_target_repos", rejected: repoCheck.rejected },
        });
      }

      const gh = context.getGitHub(context.env);
      const runRef = await gh.dispatchWorkflow({
        issueNumber: input.issueNumber,
        prompt: input.prompt,
        targetRepos: repoCheck.normalized,
        continuationRunId: state.lastCheckpointRun?.runId,
        workerWsUrl: `${wsOrigin(context.requestUrl)}/ws/runner/${input.issueNumber}`,
      });

      const dispatchRes = await stub.fetch("https://do.internal/internal/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runRef,
          initialPromptMessageId: input.messageId,
          initialPromptText: input.prompt,
        }),
      });
      if (!dispatchRes.ok) {
        const errBody = (await dispatchRes.json()) as { error?: string };
        throw new ORPCError("CONFLICT", { message: errBody.error ?? "Dispatch conflict" });
      }
      return (await dispatchRes.json()) as { ok: boolean; state: SessionState };
    }),

    cancel: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const stateRes = await stub.fetch("https://do.internal/internal/state");
      if (!stateRes.ok) {
        throw new ORPCError("NOT_FOUND", { message: "Conversation not found" });
      }
      const { state } = (await stateRes.json()) as { state: SessionState };

      if (state.activeRun) {
        const gh = context.getGitHub(context.env);
        await gh.cancelWorkflowRun(state.activeRun.runId);
      }

      const cancelRes = await stub.fetch("https://do.internal/internal/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: state.activeRun?.runId }),
      });
      return (await cancelRes.json()) as { ok: boolean; state: SessionState };
    }),

    finalize: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const stateRes = await stub.fetch("https://do.internal/internal/state");
      if (!stateRes.ok) {
        throw new ORPCError("NOT_FOUND", { message: "Conversation not found" });
      }
      const { state, jsx } = (await stateRes.json()) as { state: SessionState; jsx: string };

      if (!jsx.trim()) {
        throw new ORPCError("BAD_REQUEST", { message: "No JSX to finalize" });
      }

      const built = await buildStaticSlideHtml(jsx);
      const gh = context.getGitHub(context.env);

      const htmlSave = await gh.saveIssueArtifact({
        issueNumber: input.issueNumber,
        name: `slides-rev-${state.revision}.html`,
        type: "embedded_html",
        body: built.html,
      });
      const jsxSave = htmlSave.supported
        ? await gh.saveIssueArtifact({
            issueNumber: input.issueNumber,
            name: `slides-rev-${state.revision}.jsx`,
            type: "generic",
            body: jsx,
          })
        : { supported: false, artifactId: null, htmlUrl: null, fallbackRequired: true };

      const refRun = state.activeRun ?? state.lastCheckpointRun;
      let artifactSaved: "saved" | "failed" = htmlSave.supported ? "saved" : "failed";
      let artifactId = htmlSave.artifactId;
      let artifactUrl = htmlSave.htmlUrl;
      let sourceArtifactUrl = jsxSave.htmlUrl;

      if (htmlSave.fallbackRequired && refRun) {
        const runArtifacts = await gh.listRunArtifacts(refRun.runId);
        const slideArt = runArtifacts.find(
          (a) => !a.expired && a.name.startsWith("slide-source-run-"),
        );
        if (slideArt) {
          artifactSaved = "saved";
          artifactId = slideArt.id;
          sourceArtifactUrl = slideArt.archiveDownloadUrl;
          artifactUrl = `https://github.com/${context.env.GITHUB_CENTRAL_OWNER}/${context.env.GITHUB_CENTRAL_REPO}/actions/runs/${refRun.runId}`;
        }
      }

      if (refRun) {
        const confirmRes = await stub.fetch("https://do.internal/internal/confirm-persistence", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId: refRun.runId,
            attempt: refRun.attempt,
            persistence: {
              artifactSaved,
              artifactId,
              artifactUrl,
              artifactChecksum: built.checksumSha256,
              sourceArtifactUrl,
            },
            finalStatus: "idle",
          }),
        });
        const confirm = (await confirmRes.json()) as { state?: SessionState };
        return {
          artifact: built,
          issueArtifactsSupported: htmlSave.supported,
          usedActionsArtifactFallback: htmlSave.fallbackRequired && artifactSaved === "saved",
          confirm,
        };
      }

      return {
        artifact: built,
        issueArtifactsSupported: htmlSave.supported,
        usedActionsArtifactFallback: false,
      };
    }),
  },

  suggestions: {
    next: authed.input(NextSuggestionsInputSchema).handler(async ({ input, context }) => {
      return suggestNextPrompts(input, context.env.AI);
    }),
  },

  compare: {
    analyze: authed.input(CompareDecksInputSchema).handler(({ input }) => {
      return compareSlideDecks(input.left, input.right);
    }),
  },
};

export type AppRouter = typeof appRouter;
