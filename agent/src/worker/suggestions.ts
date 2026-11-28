import * as v from "valibot";

export interface NextPromptInput {
  title: string;
  lastPrompt?: string;
  currentSlideHeading?: string;
  slideCount: number;
}

export interface NextPromptSuggestions {
  source: "workers-ai" | "fallback";
  model: string | null;
  suggestions: string[];
}

const WORKERS_AI_MODEL = "@cf/meta/llama-3.2-3b-instruct" as const;

const SuggestionsArraySchema = v.pipe(
  v.array(v.pipe(v.string(), v.trim(), v.minLength(2), v.maxLength(120))),
  v.minLength(1),
  v.maxLength(3),
);

function buildFallbackSuggestions(input: NextPromptInput): string[] {
  if (input.slideCount <= 0) {
    return [
      "全体の構成を3〜5枚のスライド案にして提案して",
      "対象リポジトリの主要アーキテクチャを比較表にまとめて",
      "冒頭につかみと結論スライドを追加して",
    ];
  }
  const focus = input.currentSlideHeading
    ? `「${input.currentSlideHeading}」のスライド`
    : "今のスライド";
  return [
    `${focus}の文字量を減らして箇条書き3点に絞って`,
    `${focus}に2カラムの比較（Before / After）を追加して`,
    "最後にまとめとネクストアクションのスライドを追加して",
  ];
}

function parseAiResponse(raw: unknown): string[] | null {
  const text =
    typeof raw === "string"
      ? raw
      : typeof raw === "object" &&
          raw !== null &&
          "response" in raw &&
          typeof raw.response === "string"
        ? raw.response
        : null;
  if (!text) return null;

  const trimmed = text.trim();
  const jsonStart = trimmed.indexOf("[");
  const jsonEnd = trimmed.lastIndexOf("]");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = v.safeParse(
        SuggestionsArraySchema,
        JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)),
      );
      if (parsed.success) return parsed.output;
    } catch {
      // fall through to line parser
    }
  }

  const lines = trimmed
    .split("\n")
    .map((l) => l.replace(/^[-*\d.)\s]+/, "").trim())
    .filter((l) => l.length >= 2 && l.length <= 120)
    .slice(0, 3);
  return lines.length > 0 ? lines : null;
}

/**
 * Lightweight next-prompt prediction powered by Cloudflare Workers AI (Spec §12.2).
 * Suggestions are advisory only and never auto-executed.
 */
export async function suggestNextPrompts(
  input: NextPromptInput,
  ai: Ai | undefined,
): Promise<NextPromptSuggestions> {
  if (!ai) {
    return {
      source: "fallback",
      model: null,
      suggestions: buildFallbackSuggestions(input),
    };
  }

  try {
    const context = [
      `スライドタイトル: ${input.title}`,
      `現在の枚数: ${input.slideCount}`,
      input.currentSlideHeading ? `閲覧中スライド見出し: ${input.currentSlideHeading}` : null,
      input.lastPrompt ? `直前の指示: ${input.lastPrompt.slice(0, 300)}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    const response = await (
      ai as unknown as {
        run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
      }
    ).run(WORKERS_AI_MODEL, {
      messages: [
        {
          role: "system",
          content:
            "あなたはプレゼン資料制作の次の一手を提案するアシスタントです。ユーザーの次の指示候補を短い日本語で3つ、JSON配列（文字列3要素のみ）で返してください。",
        },
        { role: "user", content: context },
      ],
      max_tokens: 180,
    });

    const parsed = parseAiResponse(response);
    if (parsed) {
      return {
        source: "workers-ai",
        model: WORKERS_AI_MODEL,
        suggestions: parsed,
      };
    }
  } catch {
    // Degrade gracefully when Workers AI is unavailable or quota-limited
  }

  return {
    source: "fallback",
    model: null,
    suggestions: buildFallbackSuggestions(input),
  };
}
