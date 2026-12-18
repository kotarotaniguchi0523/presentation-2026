import { ORPCError, os } from "@orpc/server";
import * as v from "valibot";
import {
  MAX_INPUT_CHARS,
  NonEmptyIdSchema,
  PositiveIntSchema,
  RepoFullNameSchema,
  TargetRepoEntrySchema,
  ViewContextSchema,
  isResumableCheckpoint,
  isRunStreaming,
  makeConversationId,
  type RunRef,
  type SessionState,
} from "../protocol";
import type { ConversationSessionDO } from "../session/session-do";
import { compareSlideDecks } from "../slides/compare";
import { MAX_POSTS_PER_DECK, parsePostUrl, type PostRef } from "../slides/post";
import type { AccessIdentity } from "./auth";
import { buildHtmlExport } from "./export-viewer";
import { withCurrentDeck } from "./fast-path/deck-sync";
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_WORKERS_AI_MODEL,
  createClaudeProvider,
  createGeminiProvider,
  createWorkersAiProvider,
  type ClaudeCredential,
  type FastPathProvider,
} from "./fast-path/providers";
import { runQuickEdit, type QuickEditFailure } from "./fast-path/quick-edit";
import type { GitHubClient } from "./github";
import { suggestNextPrompts } from "./suggestions";
import { resolvePostCards } from "./x-posts";

export interface WorkerEnv {
  CONVERSATION_SESSION: DurableObjectNamespace<ConversationSessionDO>;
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
  /** Workers AI model for quick edits (default: DEFAULT_WORKERS_AI_MODEL). */
  FAST_PATH_MODEL?: string;
  /** Gemini model for quick edits when GEMINI_API_KEY is set (default: DEFAULT_GEMINI_MODEL). */
  FAST_PATH_GEMINI_MODEL?: string;
  /**
   * The owner's own Gemini API key, a Worker secret set outside cloudflare.config.ts (declaring it
   * there would make every deploy require it); unset leaves Gemini off.
   */
  GEMINI_API_KEY?: string;
  /** Claude model for quick edits when CLAUDE is bound (default: DEFAULT_CLAUDE_MODEL). */
  FAST_PATH_CLAUDE_MODEL?: string;
  /**
   * The Anthropic federated credential binding, declared in cloudflare.config.ts only when the
   * Anthropic federation rule's IDs are set at deploy; unbound leaves Claude off.
   */
  CLAUDE?: ClaudeCredential;
}

export interface OrpcContext {
  env: WorkerEnv;
  user: AccessIdentity;
  requestUrl: string;
  getGitHub: (env: WorkerEnv) => GitHubClient;
}

const TargetReposArraySchema = v.pipe(v.array(TargetRepoEntrySchema), v.maxLength(10));
const PromptSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS));

const IssueNumberInputSchema = v.object({ issueNumber: PositiveIntSchema });

const CreateConversationInputSchema = v.object({
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  prompt: PromptSchema,
  messageId: NonEmptyIdSchema,
  targetRepos: v.optional(TargetReposArraySchema, () => []),
});

const ContinueConversationInputSchema = v.object({
  issueNumber: PositiveIntSchema,
  prompt: PromptSchema,
  messageId: NonEmptyIdSchema,
  targetRepos: v.optional(TargetReposArraySchema),
});

const QuickEditInputSchema = v.object({
  issueNumber: PositiveIntSchema,
  prompt: PromptSchema,
  messageId: NonEmptyIdSchema,
  viewContext: v.optional(ViewContextSchema),
  scope: v.optional(v.picklist(["slide", "deck"])),
  provider: v.optional(v.picklist(["workers-ai", "gemini", "claude"])),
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

const ResolvePostsInputSchema = v.object({
  urls: v.pipe(
    v.array(
      v.pipe(
        v.string(),
        v.maxLength(300),
        v.rawTransform(({ dataset, addIssue, NEVER }) => {
          const ref = parsePostUrl(dataset.value);
          if (ref) return ref;
          addIssue({ message: "Not an X post URL" });
          return NEVER;
        }),
      ),
    ),
    v.maxLength(MAX_POSTS_PER_DECK),
  ),
});

function parseAllowedRepos(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  for (const entry of raw?.split(",") ?? []) {
    const parsed = v.safeParse(RepoFullNameSchema, entry);
    if (parsed.success) set.add(parsed.output);
  }
  return set;
}

function validateRequestedTargetRepos(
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

type ConversationStub = DurableObjectStub<ConversationSessionDO>;

export function getConversationStub(env: WorkerEnv, issueNumber: number): ConversationStub {
  const conversationId = makeConversationId(env.GITHUB_CENTRAL_REPO_ID, issueNumber);
  return env.CONVERSATION_SESSION.get(env.CONVERSATION_SESSION.idFromName(conversationId));
}

function orThrowNotFound<T>(value: T | null): T {
  if (value === null) throw new ORPCError("NOT_FOUND", { message: "Conversation not found" });
  return value;
}

function conflict(error: string, message = error): ORPCError<"CONFLICT", { error: string }> {
  return new ORPCError("CONFLICT", { message, data: { error } });
}

function checkTargetRepos(env: WorkerEnv, requested: readonly string[]): string[] {
  const repoCheck = validateRequestedTargetRepos(
    requested,
    parseAllowedRepos(env.ALLOWED_TARGET_REPOS),
  );
  if (!repoCheck.ok) {
    throw new ORPCError("FORBIDDEN", {
      message: "One or more requested repositories are not in the server allowlist",
      data: { error: "disallowed_target_repos", rejected: repoCheck.rejected },
    });
  }
  return repoCheck.normalized;
}

/**
 * A run whose runner is not connected may have ended without telling us (crash, cancellation,
 * or the checkpoint upload that follows `runner.complete`). Ask GitHub and settle it.
 */
async function reconcileIfRunnerOffline(
  ctx: Pick<OrpcContext, "env" | "getGitHub">,
  stub: ConversationStub,
  state: SessionState,
): Promise<SessionState> {
  if (!state.activeRun || state.runnerConnection === "online") {
    return state;
  }
  try {
    const runInfo = await ctx.getGitHub(ctx.env).getWorkflowRun(state.activeRun.runId);
    if (runInfo.status === "completed") {
      // GitHub answers for the run's latest attempt. A re-run started on GitHub is not this
      // conversation's run (its runner is refused), so its success says nothing of this one.
      const result = await stub.reconcileCompletedRun(
        state.activeRun.runId,
        state.activeRun.attempt,
        runInfo.attempt === state.activeRun.attempt ? runInfo.conclusion : "failure",
      );
      if (result.ok) return result.state;
    }
  } catch {
    // Do not fail state read if GitHub API is temporarily unreachable
  }
  return state;
}

/**
 * Reserve the conversation, dispatch the workflow, then attach the run. Reserving first means a
 * rejected dispatch never starts a GitHub Actions run nobody is listening to.
 */
async function dispatchRun(
  ctx: OrpcContext,
  stub: ConversationStub,
  params: {
    issueNumber: number;
    /** The user's instruction, as recorded in the chat. */
    prompt: string;
    /** What the run is told, when it says more than the instruction (see continue). */
    instructionText?: string;
    messageId: string;
    targetRepos: string[];
  },
): Promise<SessionState> {
  const reservation = await stub.reserveDispatch(params.messageId);
  if (!reservation.ok) throw conflict(reservation.error);

  const gh = ctx.getGitHub(ctx.env);
  let runRef: RunRef;
  try {
    runRef = await gh.dispatchWorkflow({
      issueNumber: params.issueNumber,
      targetRepos: params.targetRepos,
      workerWsUrl: `${wsOrigin(ctx.requestUrl)}/ws/runner/${params.issueNumber}`,
    });
  } catch (err) {
    await stub.releaseDispatch(params.messageId);
    throw err;
  }

  // From here a workflow is running: if it cannot be attached (cancelled meanwhile, or the DO
  // call failed), stop it rather than leave a run nobody listens to.
  // Resolves to the run ids GitHub would not stop, so the user can be told.
  const stopOrphan = () =>
    gh.cancelWorkflowRun(runRef.runId).then(
      (): number[] => [],
      () => [runRef.runId],
    );
  let registered: Awaited<ReturnType<ConversationStub["registerDispatchedRun"]>>;
  try {
    registered = await stub.registerDispatchedRun({
      runRef,
      initialPromptMessageId: params.messageId,
      initialPromptText: params.prompt,
      instructionText: params.instructionText,
    });
  } catch (err) {
    // The DO may have attached the run and only the answer got lost: check before stopping it.
    // (Run ids are unique per workflow run, so the id alone identifies it.)
    const stored = await stub.getState().catch(() => undefined);
    if (stored?.activeRun?.runId === runRef.runId) return stored;
    console.error("registerDispatchedRun failed", err);
    // Free the conversation only once the workflow is stopped (one run at a time). A run GitHub
    // would not stop keeps the claim until it expires, recorded so a cancel can still stop it.
    const unstoppedRunIds = await stopOrphan();
    await (
      unstoppedRunIds.length === 0
        ? stub.releaseDispatch(params.messageId)
        : stub.holdDispatchForUnstoppedRun(params.messageId, runRef)
    ).catch(() => undefined);
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "Attaching the run failed",
      data: { error: "attach_failed", unstoppedRunIds },
      cause: err,
    });
  }
  if (!registered.ok) {
    const unstoppedRunIds = await stopOrphan();
    throw new ORPCError("CONFLICT", {
      message: registered.error,
      data: { error: registered.error, unstoppedRunIds },
    });
  }
  return registered.state;
}

/** The oRPC code each quick-edit failure is thrown with; the failure itself travels in `data.error`. */
export const QUICK_EDIT_ERROR_CODE: Record<
  QuickEditFailure,
  "BAD_REQUEST" | "UNPROCESSABLE_CONTENT" | "BAD_GATEWAY" | "GATEWAY_TIMEOUT"
> = {
  no_deck: "BAD_REQUEST",
  slide_out_of_range: "BAD_REQUEST",
  no_slide_in_view: "BAD_REQUEST",
  invalid_output: "UNPROCESSABLE_CONTENT",
  locate_failed: "UNPROCESSABLE_CONTENT",
  verify_failed: "UNPROCESSABLE_CONTENT",
  provider_failed: "BAD_GATEWAY",
  provider_timeout: "GATEWAY_TIMEOUT",
};

function fastPathProvider(
  env: WorkerEnv,
  requested: "workers-ai" | "gemini" | "claude" | undefined,
): FastPathProvider {
  if (requested === "claude") {
    if (!env.CLAUDE) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Claude is not configured on this Worker",
        data: { error: "claude_not_configured" },
      });
    }
    return createClaudeProvider(env.CLAUDE, env.FAST_PATH_CLAUDE_MODEL || DEFAULT_CLAUDE_MODEL);
  }
  if (requested === "gemini") {
    if (!env.GEMINI_API_KEY) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Gemini is not configured on this Worker",
        data: { error: "gemini_not_configured" },
      });
    }
    return createGeminiProvider(
      env.GEMINI_API_KEY,
      env.FAST_PATH_GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    );
  }
  if (!env.AI) {
    throw new ORPCError("SERVICE_UNAVAILABLE", {
      message: "Workers AI is not bound to this Worker",
      data: { error: "workers_ai_unavailable" },
    });
  }
  return createWorkersAiProvider(env.AI, env.FAST_PATH_MODEL || DEFAULT_WORKERS_AI_MODEL);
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
        quickEdit: {
          workersAiModel: context.env.FAST_PATH_MODEL || DEFAULT_WORKERS_AI_MODEL,
          geminiModel: context.env.GEMINI_API_KEY
            ? context.env.FAST_PATH_GEMINI_MODEL || DEFAULT_GEMINI_MODEL
            : null,
          claudeModel: context.env.CLAUDE
            ? context.env.FAST_PATH_CLAUDE_MODEL || DEFAULT_CLAUDE_MODEL
            : null,
        },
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
      const targetRepos = checkTargetRepos(context.env, input.targetRepos);
      const issue = await context.getGitHub(context.env).createConversationIssue({
        title: input.title,
        targetRepos,
      });

      const stub = getConversationStub(context.env, issue.issueNumber);
      await stub.init({
        repositoryId: context.env.GITHUB_CENTRAL_REPO_ID,
        issueNumber: issue.issueNumber,
        issueUrl: issue.htmlUrl,
        title: issue.title,
        targetRepos,
      });
      const state = await dispatchRun(context, stub, {
        issueNumber: issue.issueNumber,
        prompt: input.prompt,
        messageId: input.messageId,
        targetRepos,
      });
      return { issue, state };
    }),

    get: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const snapshot = orThrowNotFound(await stub.getSnapshot());
      const state = await reconcileIfRunnerOffline(context, stub, snapshot.state);
      return { ...snapshot, state };
    }),

    reconcile: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const state = orThrowNotFound(await stub.getState());
      return { state: await reconcileIfRunnerOffline(context, stub, state) };
    }),

    continue: authed.input(ContinueConversationInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const state = await reconcileIfRunnerOffline(
        context,
        stub,
        orThrowNotFound(await stub.getState()),
      );
      // The run resumes the DO's checkpoint, if there is one: hand it the deck when its session
      // has not seen it (quick edits since the checkpoint, or no session to resume at all, a
      // Claude Code one from before Pi included).
      const gap = !isResumableCheckpoint(state.lastCheckpoint)
        ? "unrestored"
        : state.deckEditedSinceCheckpoint
          ? "edited"
          : null;
      let instructionText: string | undefined;
      if (gap) {
        const { jsx } = orThrowNotFound(await stub.getSnapshot());
        if (jsx) instructionText = withCurrentDeck(input.prompt, jsx, gap);
      }
      const nextState = await dispatchRun(context, stub, {
        issueNumber: input.issueNumber,
        prompt: input.prompt,
        instructionText,
        messageId: input.messageId,
        targetRepos: checkTargetRepos(context.env, input.targetRepos ?? state.targetRepos),
      });
      return { state: nextState };
    }),

    /**
     * A light edit answered by a model the Worker calls itself, in seconds, instead of a GitHub
     * Actions run. It claims the conversation like a dispatch ("editing"), so it never overlaps a
     * run or another quick edit, and commits the validated deck in one step, or nothing.
     */
    quickEdit: authed.input(QuickEditInputSchema).handler(async ({ input, context }) => {
      const provider = fastPathProvider(context.env, input.provider);
      const stub = getConversationStub(context.env, input.issueNumber);
      const reservation = await stub.reserveDispatch(input.messageId, "editing");
      if (!reservation.ok) throw conflict(reservation.error);

      // Nothing else writes the deck while the claim is held.
      const { jsx } = orThrowNotFound(await stub.getSnapshot());
      const outcome = await runQuickEdit(provider, {
        jsx,
        instruction: input.prompt,
        scope: input.scope,
        viewContext: input.viewContext,
      });
      if (!outcome.ok || !outcome.changed) {
        await stub.releaseDispatch(input.messageId);
        if (!outcome.ok) {
          throw new ORPCError(QUICK_EDIT_ERROR_CODE[outcome.error], {
            message: outcome.detail,
            data: { error: outcome.error, detail: outcome.detail },
          });
        }
        return { applied: false, scope: outcome.scope, summary: null, state: null };
      }
      const committed = await stub.commitQuickEdit({
        messageId: input.messageId,
        prompt: input.prompt,
        jsx: outcome.jsx,
        summary: outcome.summary,
      });
      if (!committed.ok) throw conflict(committed.error);
      return {
        applied: true,
        scope: outcome.scope,
        summary: outcome.summary,
        state: committed.state,
      };
    }),

    cancel: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      // GitHub first: if it will not stop the run, the conversation keeps it (one run at a time,
      // Spec §4.2) and the user can retry. The GitHub client treats "already finished" as done.
      const state = orThrowNotFound(await stub.getState());
      const gh = context.getGitHub(context.env);
      const { activeRun } = state;
      if (activeRun) {
        await gh.cancelWorkflowRun(activeRun.runId).catch((err: unknown) => {
          throw new ORPCError("BAD_GATEWAY", {
            message: `GitHub did not confirm that Run #${activeRun.runId} stopped. Try again.`,
            data: { error: "github_cancel_failed", runId: activeRun.runId },
            cause: err,
          });
        });
      }
      const {
        state: cancelledState,
        cancelled,
        cancelledRun,
      } = orThrowNotFound(await stub.markRunCancelled(state.activeRun?.runId));
      // A dispatch that attached after we read the state, or the workflow a held claim recorded
      // (see dispatchRun), was cancelled in the DO; stop it on GitHub too. This can only be
      // reported, since the cancel has already applied.
      const unstoppedRunIds: number[] = [];
      if (cancelledRun && cancelledRun.runId !== state.activeRun?.runId) {
        await gh.cancelWorkflowRun(cancelledRun.runId).catch(() => {
          unstoppedRunIds.push(cancelledRun.runId);
        });
      }
      return { state: cancelledState, cancelled, unstoppedRunIds };
    }),

    finalize: authed.input(IssueNumberInputSchema).handler(async ({ input, context }) => {
      const stub = getConversationStub(context.env, input.issueNumber);
      const { state, jsx } = orThrowNotFound(await stub.getSnapshot());
      if (isRunStreaming(state.status)) {
        throw conflict("run_in_progress", "Wait for the run to finish before saving");
      }
      if (!jsx.trim()) {
        throw new ORPCError("BAD_REQUEST", { message: "No JSX to finalize" });
      }

      const built = await buildHtmlExport(context.env, context.requestUrl, jsx);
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
        : null;

      const refRun = state.activeRun ?? state.lastDeckRun;
      let artifactSaved: "saved" | "failed" = htmlSave.supported ? "saved" : "failed";
      let artifactId = htmlSave.artifactId;
      let artifactUrl = htmlSave.htmlUrl;
      let sourceArtifactUrl = jsxSave?.htmlUrl ?? null;
      let usedActionsArtifactFallback = false;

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
          usedActionsArtifactFallback = true;
        }
      }

      const confirmed = await stub.confirmPersistence({
        revision: state.revision,
        run: state.activeRun,
        persistence: {
          artifactSaved,
          artifactId,
          artifactUrl,
          artifactChecksum: built.checksumSha256,
          sourceArtifactUrl,
        },
      });
      if (!confirmed.ok) {
        throw conflict(
          confirmed.error,
          "Slides changed while saving; save again to record the latest revision",
        );
      }
      return {
        artifact: built,
        issueArtifactsSupported: htmlSave.supported,
        usedActionsArtifactFallback,
        state: confirmed.state,
      };
    }),
  },

  suggestions: {
    next: authed.input(NextSuggestionsInputSchema).handler(async ({ input, context }) => {
      return suggestNextPrompts(input, context.env.AI);
    }),
  },

  posts: {
    /** Text cards for the X posts a deck names, read from X's oEmbed (see x-posts.ts). */
    resolve: authed.input(ResolvePostsInputSchema).handler(async ({ input }) => {
      const refs: PostRef[] = input.urls;
      const { cards, retry } = await resolvePostCards(refs);
      return { posts: cards, retry };
    }),
  },

  compare: {
    analyze: authed.input(CompareDecksInputSchema).handler(({ input }) => {
      return compareSlideDecks(input.left, input.right);
    }),
  },
};

export type AppRouter = typeof appRouter;
