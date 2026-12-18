import * as v from "valibot";
import { MAX_POSTS_PER_DECK, PostCardListSchema } from "./slides/post";

const PROTOCOL_VERSION = 1 as const;
export const MAX_WS_MESSAGE_BYTES = 256 * 1024;
export const MAX_INPUT_CHARS = 32 * 1024;
export const MAX_PENDING_INPUTS = 32;
export const MAX_EVENT_BUFFER = 500;
export const PREVIEW_CHANNEL = "suraido-preview" as const;
/**
 * Where the oRPC handler answers. The version is in the path because oRPC v1 and v2 do not share a
 * wire format: a tab opened before a deploy still calls the old path and is turned away (see
 * worker/app.ts) instead of running a procedure whose reply it cannot read.
 */
export const RPC_PREFIX = "/rpc/v2";

/**
 * Pi's session checkpoint, as the runner uploads it: a gzipped archive the Worker and the DO never
 * open. Over this size it is not kept at all (the next run starts a fresh session and is handed
 * the current deck instead), so a transcript that only grows cannot pin a conversation to an ever
 * older checkpoint.
 */
export const MAX_SESSION_CHECKPOINT_BYTES = 8 * 1024 * 1024;
/**
 * The archive format the runner writes and restores. A checkpoint stored without it was saved by
 * the Claude Code runner before the move to Pi: nothing can resume it, so it is never served and
 * the next run is handed the deck instead.
 */
export const SESSION_FORMAT = "pi-session-v1";
export const SESSION_FORMAT_HEADER = "X-Session-Format";
/** The DO stores a checkpoint as BLOB rows of at most this many bytes. */
export const SESSION_CHECKPOINT_CHUNK_BYTES = 1024 * 1024;
/** A checkpoint nobody has replaced for this long is deleted (see the DO's alarm). */
export const SESSION_CHECKPOINT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** Headers a checkpoint upload/download carries between the runner, the Worker and the DO. */
export const SESSION_SHA256_HEADER = "X-Session-Sha256";
export const SESSION_BYTES_HEADER = "X-Session-Bytes";

export const PositiveIntSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const NonNegIntSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const IntSchema = v.pipe(v.number(), v.integer());
export const NonEmptyIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
/** One `owner/repo` entry as sent by a client, before allowlist normalization. */
export const TargetRepoEntrySchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const UrlSchema = v.pipe(v.string(), v.url());

const ExecutionStatusSchema = v.picklist([
  "idle",
  "dispatching",
  "running",
  "finalizing",
  "failed",
  "cancelled",
  /** A quick edit (Worker-side model call, no GitHub run) holds the conversation. */
  "editing",
]);
export type ExecutionStatus = v.InferOutput<typeof ExecutionStatusSchema>;

/** The agent is (about to be) producing output: input goes to the live run and saving would race it. */
export function isRunStreaming(status: ExecutionStatus): boolean {
  return status === "dispatching" || status === "running";
}

const ConnectionStatusSchema = v.picklist(["online", "offline"]);

const AckStageSchema = v.picklist(["do_accepted", "runner_accepted", "model_accepted"]);
export type AckStage = v.InferOutput<typeof AckStageSchema>;

const RunRefSchema = v.object({
  repositoryId: NonEmptyIdSchema,
  runId: PositiveIntSchema,
  attempt: PositiveIntSchema,
});
export type RunRef = v.InferOutput<typeof RunRefSchema>;

const SaveOutcomeSchema = v.picklist(["unknown", "saved", "failed"]);

/**
 * What became of a run's Pi session: "none" (nothing to save: Pi took no instruction),
 * "pending" (uploaded; kept only if the run succeeds), "saved" (the run succeeded, so the next run
 * resumes it), "failed" (it could not be uploaded), "discarded" (uploaded, but the run did not
 * succeed).
 */
const SessionSaveSchema = v.picklist([
  "unknown",
  "none",
  "pending",
  "saved",
  "failed",
  "discarded",
]);
export type SessionSave = v.InferOutput<typeof SessionSaveSchema>;

const PersistenceStateSchema = v.object({
  sessionSaved: SessionSaveSchema,
  artifactSaved: SaveOutcomeSchema,
  artifactUrl: v.nullable(UrlSchema),
  artifactId: v.nullable(NonEmptyIdSchema),
  artifactChecksum: v.nullable(NonEmptyIdSchema),
  sourceArtifactUrl: v.nullable(UrlSchema),
});
export type PersistenceState = v.InferOutput<typeof PersistenceStateSchema>;

/** A SHA-256 digest as lowercase hex. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** An agent session stored in the DO, as its run's runner uploaded it. */
const SessionCheckpointSchema = v.object({
  /** The run whose runner uploaded it. */
  run: RunRefSchema,
  /** Which stored generation of chunks holds it. */
  generation: PositiveIntSchema,
  bytes: PositiveIntSchema,
  sha256: v.pipe(v.string(), v.regex(SHA256_HEX)),
  /** Epoch ms; the checkpoint is deleted SESSION_CHECKPOINT_RETENTION_MS after it. */
  savedAt: NonNegIntSchema,
  /** SESSION_FORMAT; absent on a Claude Code session saved before the move to Pi. */
  format: v.optional(v.literal(SESSION_FORMAT)),
});
export type SessionCheckpoint = v.InferOutput<typeof SessionCheckpointSchema>;

/** Whether the next run can resume `checkpoint` (a Claude Code one from before Pi cannot). */
export function isResumableCheckpoint(
  checkpoint: SessionCheckpoint | null,
): checkpoint is SessionCheckpoint {
  return checkpoint?.format === SESSION_FORMAT;
}

const SessionStateSchema = v.object({
  conversationId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  repositoryId: NonEmptyIdSchema,
  issueNumber: PositiveIntSchema,
  issueUrl: v.nullable(UrlSchema),
  title: v.pipe(v.string(), v.maxLength(256)),
  targetRepos: v.pipe(v.array(TargetRepoEntrySchema), v.maxLength(20)),
  activeRun: v.nullable(RunRefSchema),
  /** The session the next run resumes: the latest one saved by a run that succeeded. */
  lastCheckpoint: v.nullable(SessionCheckpointSchema),
  /**
   * The active run's uploaded session, adopted as lastCheckpoint only once GitHub reports the run
   * succeeded (and discarded otherwise). Never served.
   */
  pendingCheckpoint: v.nullable(SessionCheckpointSchema),
  /** The last run that wrote a deck, whose Actions artifact (slides.jsx) holds it. */
  lastDeckRun: v.nullable(RunRefSchema),
  status: ExecutionStatusSchema,
  runnerConnection: ConnectionStatusSchema,
  revision: NonNegIntSchema,
  lastSeq: NonNegIntSchema,
  persistence: PersistenceStateSchema,
  /**
   * The deck changed after the last checkpoint was saved (a quick edit, or a run that did not save
   * its session), so the Pi session the next run resumes has not seen it (absent on states
   * stored before quick edits existed).
   */
  deckEditedSinceCheckpoint: v.optional(v.boolean()),
  updatedAt: v.pipe(v.string(), v.minLength(1)),
});
export type SessionState = v.InferOutput<typeof SessionStateSchema>;

const SlideLayoutIssueSchema = v.object({
  slideIndex: NonNegIntSchema,
  kind: v.picklist(["clip_bottom", "clip_right", "small_text", "low_contrast", "broken_image"]),
  message: v.pipe(v.string(), v.maxLength(300)),
});
export type SlideLayoutIssue = v.InferOutput<typeof SlideLayoutIssueSchema>;

export const ViewContextSchema = v.object({
  slideIndex: NonNegIntSchema,
  slideCount: NonNegIntSchema,
  selectedNote: v.optional(v.pipe(v.string(), v.maxLength(512))),
  layoutIssues: v.optional(v.pipe(v.array(SlideLayoutIssueSchema), v.maxLength(12))),
});
export type ViewContext = v.InferOutput<typeof ViewContextSchema>;

const ChatRecordSchema = v.object({
  id: NonEmptyIdSchema,
  role: v.picklist(["user", "assistant", "system"]),
  text: v.string(),
  ackStage: v.optional(AckStageSchema),
  createdAt: v.pipe(v.string(), v.minLength(1)),
});
export type ChatRecord = v.InferOutput<typeof ChatRecordSchema>;

const RunEventPayloadSchema = v.variant("type", [
  v.object({
    type: v.literal("text.delta"),
    text: v.pipe(v.string(), v.maxLength(64 * 1024)),
  }),
  v.object({
    type: v.literal("jsx.delta"),
    text: v.pipe(v.string(), v.maxLength(64 * 1024)),
  }),
  v.object({
    type: v.literal("jsx.reset"),
    reason: v.optional(v.pipe(v.string(), v.maxLength(256))),
  }),
  v.object({
    type: v.literal("run.status"),
    status: ExecutionStatusSchema,
    detail: v.optional(v.pipe(v.string(), v.maxLength(512))),
  }),
  v.object({
    type: v.literal("input.ack"),
    messageId: NonEmptyIdSchema,
    stage: AckStageSchema,
  }),
  v.object({
    type: v.literal("interrupt.result"),
    commandId: NonEmptyIdSchema,
    stopped: v.boolean(),
    resumable: v.boolean(),
    detail: v.optional(v.pipe(v.string(), v.maxLength(512))),
  }),
  v.object({
    type: v.literal("persistence.update"),
    persistence: v.partial(PersistenceStateSchema),
  }),
  v.object({
    type: v.literal("error"),
    message: v.pipe(v.string(), v.maxLength(1024)),
    code: v.optional(v.pipe(v.string(), v.maxLength(64))),
  }),
]);
export type RunEventPayload = v.InferOutput<typeof RunEventPayloadSchema>;

/**
 * Events a quick edit writes carry this attempt. GitHub numbers attempts from 1, so they can never
 * be mistaken for a workflow run's; their runId is the revision the edit produced.
 */
export const QUICK_EDIT_ATTEMPT = 0;

const RunEventSchema = v.object({
  version: v.literal(PROTOCOL_VERSION),
  runId: PositiveIntSchema,
  attempt: NonNegIntSchema,
  seq: PositiveIntSchema,
  revision: NonNegIntSchema,
  event: RunEventPayloadSchema,
});
export type RunEvent = v.InferOutput<typeof RunEventSchema>;

export const ClientCommandSchema = v.variant("type", [
  v.object({
    type: v.literal("input"),
    messageId: NonEmptyIdSchema,
    text: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS)),
    viewContext: v.optional(ViewContextSchema),
  }),
  v.object({
    type: v.literal("interrupt"),
    commandId: NonEmptyIdSchema,
  }),
  /** End the live run once its current reply is done, so its checkpoint is saved and it frees the conversation. */
  v.object({
    type: v.literal("close"),
    commandId: NonEmptyIdSchema,
  }),
  v.object({
    type: v.literal("resume"),
    afterSeq: NonNegIntSchema,
  }),
]);

export const RunnerToDoMessageSchema = v.variant("type", [
  v.object({
    type: v.literal("runner.hello"),
    runId: PositiveIntSchema,
    attempt: PositiveIntSchema,
    sessionId: v.optional(NonEmptyIdSchema),
    resumed: v.boolean(),
  }),
  v.object({
    type: v.literal("runner.event"),
    eventId: NonEmptyIdSchema,
    runId: PositiveIntSchema,
    attempt: PositiveIntSchema,
    revision: NonNegIntSchema,
    payload: RunEventPayloadSchema,
  }),
  v.object({
    type: v.literal("runner.input_ack"),
    messageId: NonEmptyIdSchema,
    stage: v.picklist(["runner_accepted", "model_accepted"]),
  }),
  v.object({
    type: v.literal("runner.interrupt_ack"),
    commandId: NonEmptyIdSchema,
    stopped: v.boolean(),
    resumable: v.boolean(),
    detail: v.optional(v.pipe(v.string(), v.maxLength(512))),
  }),
  v.object({
    type: v.literal("runner.complete"),
    runId: PositiveIntSchema,
    attempt: PositiveIntSchema,
    exitCode: IntSchema,
    sessionId: v.optional(NonEmptyIdSchema),
    /**
     * The relay's checkpoint upload: "uploaded" (the Worker confirmed it), "failed" (it was not
     * kept), "none" (nothing to save: Pi took no instruction).
     */
    sessionCheckpoint: v.picklist(["uploaded", "failed", "none"]),
    finalJsx: v.optional(v.pipe(v.string(), v.maxLength(512 * 1024))),
  }),
]);
export type RunnerToDoMessage = v.InferOutput<typeof RunnerToDoMessageSchema>;

export const DoToRunnerMessageSchema = v.variant("type", [
  v.object({
    type: v.literal("do.ack"),
    eventId: NonEmptyIdSchema,
    seq: PositiveIntSchema,
  }),
  v.object({
    type: v.literal("do.input"),
    messageId: NonEmptyIdSchema,
    text: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS)),
    viewContext: v.optional(ViewContextSchema),
  }),
  v.object({
    type: v.literal("do.interrupt"),
    commandId: NonEmptyIdSchema,
  }),
  v.object({
    type: v.literal("do.close"),
    commandId: NonEmptyIdSchema,
  }),
  v.object({
    type: v.literal("do.reauth_required"),
    reason: v.pipe(v.string(), v.maxLength(256)),
  }),
]);
export type DoToRunnerMessage = v.InferOutput<typeof DoToRunnerMessageSchema>;

export const DoToBrowserMessageSchema = v.variant("type", [
  v.object({
    type: v.literal("snapshot"),
    fullReload: v.boolean(),
    state: SessionStateSchema,
    chatMessages: v.array(ChatRecordSchema),
    jsxSnapshot: v.string(),
    jsxFinalized: v.boolean(),
    snapshotSeq: NonNegIntSchema,
    events: v.array(RunEventSchema),
    droppedGap: v.optional(
      v.object({
        fromSeq: PositiveIntSchema,
        toSeq: PositiveIntSchema,
      }),
    ),
  }),
  v.object({
    type: v.literal("chat.append"),
    message: ChatRecordSchema,
  }),
  v.object({
    type: v.literal("event"),
    event: RunEventSchema,
  }),
  v.object({
    type: v.literal("state"),
    state: SessionStateSchema,
  }),
  v.object({
    type: v.literal("error"),
    message: v.pipe(v.string(), v.maxLength(1024)),
    code: v.optional(v.pipe(v.string(), v.maxLength(64))),
  }),
]);
export type DoToBrowserMessage = v.InferOutput<typeof DoToBrowserMessageSchema>;

export const PreviewHostMessageSchema = v.variant("type", [
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("reset"),
    revision: NonNegIntSchema,
  }),
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("jsx.delta"),
    revision: NonNegIntSchema,
    text: v.pipe(v.string(), v.maxLength(128 * 1024)),
  }),
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("jsx.snapshot"),
    revision: NonNegIntSchema,
    text: v.pipe(v.string(), v.maxLength(512 * 1024)),
    finalized: v.boolean(),
  }),
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("end"),
    revision: NonNegIntSchema,
  }),
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("navigate"),
    action: v.picklist(["prev", "next", "goto", "overview"]),
    index: v.optional(NonNegIntSchema),
  }),
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("posts"),
    posts: PostCardListSchema,
  }),
]);
export type PreviewHostMessage = v.InferOutput<typeof PreviewHostMessageSchema>;

export const PreviewFrameMessageSchema = v.variant("type", [
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("ready"),
  }),
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("deck.state"),
    revision: NonNegIntSchema,
    index: NonNegIntSchema,
    step: NonNegIntSchema,
    steps: PositiveIntSchema,
    total: NonNegIntSchema,
    finalized: v.boolean(),
    errorCount: NonNegIntSchema,
    errors: v.pipe(v.array(v.pipe(v.string(), v.maxLength(512))), v.maxLength(20)),
    layoutIssues: v.optional(v.pipe(v.array(SlideLayoutIssueSchema), v.maxLength(12))),
  }),
  // The X posts the drawn deck names; the host reads them and answers with "posts".
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("posts.wanted"),
    urls: v.pipe(v.array(v.pipe(v.string(), v.maxLength(300))), v.maxLength(MAX_POSTS_PER_DECK)),
  }),
  // A reader clicked a post's link; the sandboxed frame cannot open a tab itself.
  v.object({
    channel: v.literal(PREVIEW_CHANNEL),
    type: v.literal("post.open"),
    url: v.pipe(v.string(), v.maxLength(300)),
  }),
]);
export type PreviewFrameMessage = v.InferOutput<typeof PreviewFrameMessageSchema>;

/** Positive decimal integer sent as a string (no leading zero), e.g. GitHub `run_id` or a route param. */
export const PositiveNumericStringSchema = v.pipe(
  v.string(),
  v.digits(),
  v.check((s) => !s.startsWith("0"), "Must not start with 0"),
  v.toNumber(),
  v.safeInteger(),
  v.minValue(1),
);

/** GitHub `owner/repo`, trimmed and lowercased (GitHub names are case-insensitive). */
export const RepoFullNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.toLowerCase(),
  v.maxLength(200),
  v.regex(/^[\w.-]+\/[\w.-]+$/, "Must be owner/repo"),
);

/** Repository ID (`repository_id` claim / `GITHUB_CENTRAL_REPO_ID`). */
const RepositoryIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.regex(/^[\w.-]+$/),
);

export function makeConversationId(repositoryId: string, issueNumber: number): string {
  if (!v.safeParse(RepositoryIdSchema, repositoryId).success) {
    throw new Error(`Invalid repositoryId: ${repositoryId}`);
  }
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new Error(`Invalid issueNumber: ${issueNumber}`);
  }
  return `${repositoryId}:${issueNumber}`;
}

export function createInitialPersistence(): PersistenceState {
  return {
    sessionSaved: "unknown",
    artifactSaved: "unknown",
    artifactUrl: null,
    artifactId: null,
    artifactChecksum: null,
    sourceArtifactUrl: null,
  };
}

export function byteLengthUtf8(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
