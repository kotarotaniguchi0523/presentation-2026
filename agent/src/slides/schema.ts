import {
  createSchemaChecks,
  formatPromptContract,
  type ComponentSchemaEntry,
  type SchemaChecks,
} from "@ingenui/incremental-jsx-parser/core";
import { defineGenUiSchema } from "ingenui/schema";
import { formatGenUiPrompt } from "ingenui/server";
import * as v from "valibot";

/** `Slide path` prop: a URL slug such as `intro` or `async-react`. */
export const SlidePathSchema = v.pipe(v.string(), v.maxLength(64), v.slug());

/** `Comparison ratio` prop: positive `fr` tracks only, e.g. `"2fr 1fr"` (safe to inline as CSS). */
export const GridRatioSchema = v.pipe(
  v.string(),
  v.trim(),
  v.check((ratio) => {
    const tracks = ratio.split(" ").filter(Boolean);
    return (
      tracks.length >= 1 &&
      tracks.length <= 4 &&
      tracks.every((t) => t.endsWith("fr") && Number(t.slice(0, -2)) > 0)
    );
  }, "ratio must be 1-4 positive fr tracks"),
);

/**
 * Shared GenUI slide component catalog (`ingenui/schema` — React-free).
 *
 * Used identically by:
 * - Server / Runner prompt generation (`formatSlideDeckPrompt`)
 * - Server / Runner stream validation (`ingenui/server`)
 * - Browser / Preview incremental parser (`@ingenui/incremental-jsx-parser/core`)
 *
 * Security policy (Spec §7.4):
 * - Raw intrinsic HTML elements are forbidden (`elements: []`).
 * - Dynamic executable actions are disabled (`dynamicActions: false`).
 * - Event handler props (`onClick`, etc.) are not declared and therefore rejected.
 */
const slideDeckSchema = defineGenUiSchema({
  elements: [],
  dynamicActions: false,
  mismatchedTag: "autoclose",
  components: {
    Deck: {
      props: {
        title: "string",
        theme: "string",
      },
      description:
        'Root presentation container. Wrap all Slide elements inside a single <Deck>. theme: "olivia" | "noel" | "nine009" | "botanical" | "dolch" | "laser".',
    },
    Slide: {
      props: {
        layout: "string",
        path: "string",
      },
      description:
        'One presentation slide. layout: "pad" (default) | "center" | "cover" | "divider". path: optional URL slug.',
    },
    Heading: {
      props: {
        level: "number",
      },
      description:
        "Main slide title. Use level={1} on cover slides and level={2} (default) on content slides.",
    },
    Subheading: {
      props: {},
      description: "Section subheading inside a slide or column.",
    },
    Lead: {
      props: {},
      description: "Single bold takeaway or subtitle line.",
    },
    Paragraph: {
      props: {},
      description: "Concise body paragraph (1-2 sentences).",
    },
    Aside: {
      props: {},
      description: "Muted small note or source citation.",
    },
    List: {
      props: {
        ordered: "boolean",
      },
      description: "Bulleted (default) or numbered (ordered={true}) list of Item children.",
    },
    Item: {
      props: {},
      description: "One entry inside a List.",
    },
    Step: {
      props: {
        n: "number",
      },
      description: "Progressive reveal wrapper around one child element.",
    },
    Code: {
      props: {
        language: "string",
        label: "string",
        size: "string",
      },
      description: 'Code snippet block. size: "m" (default) | "s". Keep lines concise.',
    },
    Comparison: {
      props: {
        ratio: "string",
        align: "string",
      },
      description:
        'Side-by-side columns holding Column children. ratio: 1-4 "fr" tracks, e.g. "1fr 1fr", "2fr 1fr". align: "start" | "center" | "end" | "stretch".',
    },
    Column: {
      props: {
        heading: "string",
      },
      description: "One column inside Comparison, with an optional heading.",
    },
    Table: {
      props: {},
      description: "Simple 2-3 column comparison table containing Row elements.",
    },
    Row: {
      props: {
        header: "boolean",
      },
      description: "One row inside Table. Set header={true} on the header row.",
    },
    Cell: {
      props: {},
      description: "One cell inside Row.",
    },
    Stat: {
      props: {
        value: "string",
        label: "string",
      },
      description: "Prominent metric number (value) with a short caption (label).",
    },
    Callout: {
      props: {
        tone: "string",
      },
      description: 'Highlighted summary box at the bottom of a slide. tone: "accent" | "muted".',
    },
    Quote: {
      props: {
        cite: "string",
      },
      description: "Quoted text block with optional attribution (cite).",
    },
    Image: {
      props: {
        src: "string",
        alt: "string",
        caption: "string",
      },
      description: "Image from an allowed HTTPS origin. Never use data: or javascript: URLs.",
    },
    Link: {
      props: {
        href: "string",
      },
      description: "External HTTPS reference link.",
    },
    Post: {
      props: {
        url: "string",
      },
      description:
        "An X (Twitter) post shown as a text card: its words, author and date. url: the post's https://x.com/<user>/status/<id> address. Self-closing; write only posts the user gave you.",
    },
  },
});

export type AllowedTheme = "olivia" | "noel" | "nine009" | "botanical" | "dolch" | "laser";

export const ALLOWED_THEMES: ReadonlySet<string> = new Set<AllowedTheme>([
  "olivia",
  "noel",
  "nine009",
  "botanical",
  "dolch",
  "laser",
]);

function slideComponentEntries(): Record<string, ComponentSchemaEntry | true> {
  const components: Record<string, ComponentSchemaEntry | true> = {};
  for (const [name, def] of Object.entries(slideDeckSchema.components)) {
    components[name] = def.props ? { props: def.props, description: def.description } : true;
  }
  return components;
}

export function createSlideSchemaChecks(): SchemaChecks {
  return createSchemaChecks({
    elements: [],
    components: slideComponentEntries(),
  });
}

/** The same catalog as a contract for a model whose whole reply is JSX (no Markdown, no fences). */
export function formatSlideJsxContract(): string {
  return formatPromptContract({ elements: [], components: slideComponentEntries() });
}

export function formatSlideDeckPrompt(): string {
  return formatGenUiPrompt(slideDeckSchema);
}

/**
 * Strict URL validation for Image/Link components (Spec §7.4).
 * - Only `https:` scheme is permitted.
 * - Rejects `javascript:`, `data:`, `vbscript:`, `http:`, `file:`, and protocol-relative URLs.
 * - When `allowedHosts` is non-empty, the hostname must match an entry (exact or subdomain).
 */
export function sanitizeHttpsUrl(raw: unknown, allowedHosts?: readonly string[]): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (allowedHosts && allowedHosts.length > 0) {
    const host = parsed.hostname.toLowerCase();
    const ok = allowedHosts.some((allowed) => {
      const normalized = allowed.trim().toLowerCase();
      if (!normalized) return false;
      return host === normalized || host.endsWith(`.${normalized}`);
    });
    if (!ok) return null;
  }
  return parsed.toString();
}
