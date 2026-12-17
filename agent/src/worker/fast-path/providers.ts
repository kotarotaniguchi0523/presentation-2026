import type Anthropic from "@anthropic-ai/sdk";
import type { Models, ThinkingLevel } from "@google/genai/web";

/**
 * The models a quick edit can call. Each turns a system prompt and a user message into the
 * model's reply as text chunks; the caller collects them and validates the whole reply.
 */

type FastPathProviderId = "workers-ai" | "gemini" | "claude";

export interface SlideEditRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Token counts, when the provider reports them (the evaluation script turns them into cost). */
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
}

export interface FastPathProvider {
  id: FastPathProviderId;
  model: string;
  streamSlideEdit(request: SlideEditRequest): AsyncIterable<string>;
}

/**
 * Free on the Workers Free plan (not among the models the 2026-07-28 change moved to Workers
 * Paid), multilingual, 256K context, and cheap per call: 9,091 Neurons per million input tokens
 * and 27,273 per million output tokens. Its thinking is off unless the prompt turns it on.
 */
export const DEFAULT_WORKERS_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";
/** Paid tier only; quick edits ask for its lowest thinking level to keep them quick. */
export const DEFAULT_GEMINI_MODEL = "gemini-4-neon";
/** The model the Slide Agent's runs use too; quick edits ask for low effort to keep them quick. */
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";

/** The slice of the `AI` binding a quick edit uses (also met by the evaluation script's REST shim). */
export interface AiRunner {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: { signal?: AbortSignal; tags?: string[] },
  ): Promise<unknown>;
}

/** `value` as an object to read fields from (null and undefined both read as nothing). */
function record(value: unknown): Record<string, unknown> | null | undefined {
  return typeof value === "object" ? (value as Record<string, unknown> | null) : undefined;
}

/**
 * The text in one Workers AI result or stream event: `{ response }` from the older models, or an
 * OpenAI-style `choices[0]` delta or message. Reasoning fields are never part of the reply.
 */
function workersAiText(json: unknown): string {
  const response = record(json)?.response;
  if (typeof response === "string") return response;
  const choices = record(json)?.choices;
  const first = record(Array.isArray(choices) ? choices[0] : undefined);
  const content = (record(first?.delta) ?? record(first?.message))?.content;
  return typeof content === "string" ? content : "";
}

function workersAiUsage(json: unknown, onUsage: SlideEditRequest["onUsage"]): void {
  const usage = record(record(json)?.usage);
  if (usage && typeof usage.prompt_tokens === "number") {
    onUsage?.({
      inputTokens: usage.prompt_tokens,
      outputTokens: Number(usage.completion_tokens ?? 0),
    });
  }
}

/**
 * Read a Workers AI server-sent event stream: `data: {json}` lines, split anywhere across chunks
 * (including inside a multi-byte character), ending with `data: [DONE]`.
 */
export async function* readWorkersAiStream(
  stream: ReadableStream<Uint8Array>,
  onUsage?: SlideEditRequest["onUsage"],
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffered = "";
  const parse = (line: string): string => {
    if (!line.startsWith("data:")) return "";
    let json: unknown;
    try {
      json = JSON.parse(line.slice("data:".length));
    } catch {
      return ""; // [DONE], or a line that is not an event
    }
    workersAiUsage(json, onUsage);
    return workersAiText(json);
  };
  for await (const chunk of stream) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop()!;
    for (const line of lines) {
      const text = parse(line);
      if (text) yield text;
    }
  }
  const text = parse(buffered + decoder.decode());
  if (text) yield text;
}

export function createWorkersAiProvider(ai: AiRunner, model: string): FastPathProvider {
  return {
    id: "workers-ai",
    model,
    async *streamSlideEdit(request) {
      const result = await ai.run(
        model,
        {
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
          stream: true,
          max_tokens: request.maxOutputTokens,
          temperature: 0.2,
        },
        { signal: request.signal, tags: ["quick-edit"] },
      );
      if (result instanceof ReadableStream) {
        yield* readWorkersAiStream(result as ReadableStream<Uint8Array>, request.onUsage);
      } else {
        // A model that does not stream answers with the whole result at once.
        workersAiUsage(result, request.onUsage);
        yield workersAiText(result);
      }
    },
  };
}

export type GeminiModels = Pick<Models, "generateContentStream">;

/** The official SDK's fetch-only web build, loaded on first use (it is large and optional). */
export async function loadGeminiModels(apiKey: string): Promise<GeminiModels> {
  const { GoogleGenAI } = await import("@google/genai/web");
  return new GoogleGenAI({ apiKey }).models;
}

export function createGeminiProvider(
  apiKey: string,
  model: string,
  loadModels: (apiKey: string) => Promise<GeminiModels> = loadGeminiModels,
): FastPathProvider {
  return {
    id: "gemini",
    model,
    async *streamSlideEdit(request) {
      const models = await loadModels(apiKey);
      const stream = await models.generateContentStream({
        model,
        contents: request.user,
        config: {
          systemInstruction: request.system,
          maxOutputTokens: request.maxOutputTokens,
          // Gemini 3 and later take thinking levels; "LOW" keeps a light edit quick.
          thinkingConfig: { thinkingLevel: "LOW" as ThinkingLevel },
          abortSignal: request.signal,
        },
      });
      for await (const chunk of stream) {
        const usage = chunk.usageMetadata;
        if (usage?.promptTokenCount !== undefined) {
          request.onUsage?.({
            inputTokens: usage.promptTokenCount,
            outputTokens: usage.candidatesTokenCount ?? 0,
          });
        }
        if (chunk.text) yield chunk.text;
      }
    },
  };
}

/**
 * A Cloudflare federated credential binding (`provider: "anthropic"`): it exchanges the Worker's
 * OIDC token through Anthropic Workload Identity Federation and attaches a short-lived token to
 * each request outside the Worker, so no API key is stored and none is visible here.
 */
export interface ClaudeCredential {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export type ClaudeMessages = Pick<Anthropic["beta"]["messages"], "stream">;

/** The official SDK, loaded on first use, sending every request through the binding. */
async function loadClaudeMessages(credential: ClaudeCredential): Promise<ClaudeMessages> {
  const { default: AnthropicClient } = await import("@anthropic-ai/sdk");
  return new AnthropicClient({
    // Required by the SDK; the binding strips it and attaches the exchanged token.
    apiKey: "binding",
    fetch: (url, init) => credential.fetch(url, init),
  }).beta.messages;
}

export function createClaudeProvider(
  credential: ClaudeCredential,
  model: string,
  loadMessages: (credential: ClaudeCredential) => Promise<ClaudeMessages> = loadClaudeMessages,
): FastPathProvider {
  return {
    id: "claude",
    model,
    async *streamSlideEdit(request) {
      const messages = await loadMessages(credential);
      const stream = messages.stream(
        {
          model,
          max_tokens: request.maxOutputTokens,
          system: request.system,
          messages: [{ role: "user", content: request.user }],
          output_config: { effort: "low" },
          // A request a safety classifier declines is retried on the model Anthropic picks.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal: request.signal },
      );
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield event.delta.text;
        }
      }
      const message = await stream.finalMessage();
      request.onUsage?.({
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
      });
      if (message.stop_reason === "refusal") {
        throw new Error(
          `Claude declined the edit (${message.stop_details?.category ?? "refusal"})`,
        );
      }
    },
  };
}
