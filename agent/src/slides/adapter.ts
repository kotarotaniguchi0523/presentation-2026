import {
  UNSUPPORTED_EXPRESSION,
  type ElementNode,
  type Node,
  type PropValue,
} from "@ingenui/incremental-jsx-parser/core";
import {
  Aside,
  Center,
  Code,
  Cols,
  Cover,
  Divider,
  Figure,
  Lead,
  Pad,
  Side,
  Stat,
  Step,
  type Child,
} from "suraido.js";
import { Fragment, jsx } from "suraido.js/jsx-runtime";
import * as v from "valibot";
import { MAX_POSTS_PER_DECK, parsePostUrl, type PostCard, type PostRef } from "./post";
import {
  ALLOWED_THEMES,
  GridRatioSchema,
  sanitizeHttpsUrl,
  SlidePathSchema,
  type AllowedTheme,
} from "./schema";

export interface AdapterOptions {
  /** Optional allowlist of HTTPS hostnames permitted for <Image src> */
  allowedImageHosts?: readonly string[];
  /** X posts the Worker has read, by post id; a <Post> without one shows its link alone. */
  posts?: ReadonlyMap<string, PostCard>;
  /**
   * Opens a post's page for the reader. The preview frame cannot open a tab itself (its sandbox
   * has no allow-popups), so it asks the host page; without this the link opens as a link does.
   */
  openPost?: (url: string) => void;
}

export interface ExtractedDeck {
  title: string | null;
  theme: AllowedTheme;
  slides: readonly ElementNode[];
}

function stringProp(node: ElementNode, key: string): string | undefined {
  const val = node.props[key];
  return typeof val === "string" ? val : undefined;
}

function numberProp(node: ElementNode, key: string): number | undefined {
  const val = node.props[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function booleanProp(node: ElementNode, key: string): boolean {
  return node.props[key] === true;
}

function extractPlainText(nodes: readonly Node[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === "text") {
      parts.push(node.value);
    } else if (node.kind === "expression") {
      if (
        node.value !== UNSUPPORTED_EXPRESSION &&
        (typeof node.value === "string" || typeof node.value === "number")
      ) {
        parts.push(String(node.value));
      }
    } else if (node.kind === "element" || node.kind === "fragment") {
      parts.push(extractPlainText(node.children));
    }
  }
  return parts.join("");
}

/**
 * Extract the presentation root (<Deck>) and its ordered <Slide> nodes from an
 * ingenui incremental AST. Works while <Deck> and its last <Slide> are still open.
 */
export function extractDeckFromAst(tree: readonly Node[]): ExtractedDeck {
  let title: string | null = null;
  let theme: AllowedTheme = "olivia";
  const slides: ElementNode[] = [];

  for (const node of tree) {
    if (node.kind !== "element") continue;
    if (node.tag === "Deck") {
      const rawTitle = stringProp(node, "title");
      if (rawTitle) title = rawTitle;
      const rawTheme = stringProp(node, "theme");
      if (rawTheme && ALLOWED_THEMES.has(rawTheme)) {
        theme = rawTheme as AllowedTheme;
      }
      for (const child of node.children) {
        if (child.kind === "element" && child.tag === "Slide") {
          slides.push(child);
        }
      }
      break;
    }
    if (node.tag === "Slide") {
      slides.push(node);
    }
  }

  return { title, theme, slides };
}

function renderPendingIndicator(isStreaming: boolean): Child {
  if (!isStreaming) return null;
  return jsx("span", {
    class: "genui-streaming-cursor",
    "aria-hidden": "true",
    children: "▍",
  });
}

function renderPropNode(val: PropValue, opts: AdapterOptions): Child {
  if (typeof val === "string" || typeof val === "number") return String(val);
  if (val && typeof val === "object" && "kind" in val) {
    return astNodeToSuraidoChild(val, opts);
  }
  return null;
}

function renderChildren(nodes: readonly Node[], opts: AdapterOptions): Child[] {
  const out: Child[] = [];
  for (const node of nodes) {
    const rendered = astNodeToSuraidoChild(node, opts);
    if (rendered !== null && rendered !== undefined && rendered !== false) {
      out.push(rendered);
    }
  }
  return out;
}

function renderTable(node: ElementNode, opts: AdapterOptions): Child {
  const headerRows: ElementNode[] = [];
  const bodyRows: ElementNode[] = [];

  for (const child of node.children) {
    if (child.kind === "element" && child.tag === "Row") {
      if (booleanProp(child, "header")) {
        headerRows.push(child);
      } else {
        bodyRows.push(child);
      }
    }
  }

  // If no explicit header row was marked and we have >= 1 row, render all as tbody
  const renderRow = (row: ElementNode, isHeader: boolean): Child => {
    const cells: Child[] = [];
    for (const c of row.children) {
      if (c.kind === "element" && c.tag === "Cell") {
        cells.push(
          jsx(isHeader ? "th" : "td", {
            scope: isHeader ? "col" : undefined,
            children: renderChildren(c.children, opts),
          }),
        );
      }
    }
    return jsx("tr", { children: cells });
  };

  return jsx("table", {
    class: "suraido-matrix genui-table",
    children: [
      headerRows.length > 0
        ? jsx("thead", { children: headerRows.map((r) => renderRow(r, true)) })
        : null,
      jsx("tbody", { children: bodyRows.map((r) => renderRow(r, false)) }),
    ],
  });
}

/**
 * An X post as a card of text: never X's widget, so nothing of X's runs in the preview or the
 * exported file. Until (or unless) the Worker has read the post, the card says where it lives.
 */
function renderPost(node: ElementNode, opts: AdapterOptions, streamingClass?: string): Child {
  const ref = parsePostUrl(node.props.url);
  if (!ref) {
    return jsx("div", {
      class: "genui-blocked-media",
      children: "Blocked post URL (not an X post)",
    });
  }
  const card = opts.posts?.get(ref.id);
  const byline = card ? `${card.authorName} @${card.authorHandle}` : `@${ref.handle}`;
  return jsx("figure", {
    class: `genui-post${card ? "" : " is-unresolved"}${streamingClass ? ` ${streamingClass}` : ""}`,
    children: [
      jsx("blockquote", {
        class: "genui-post-text",
        children: card ? card.text : "X の投稿",
      }),
      jsx("figcaption", {
        class: "genui-post-meta",
        children: [
          jsx("span", { class: "genui-post-author", children: byline }),
          card?.date ? jsx("span", { children: card.date }) : null,
          jsx("a", {
            href: ref.url,
            target: "_blank",
            rel: "noopener noreferrer",
            onClick: opts.openPost
              ? (event: MouseEvent) => {
                  event.preventDefault();
                  opts.openPost?.(ref.url);
                }
              : undefined,
            children: "x.com で開く",
          }),
        ],
      }),
    ],
  });
}

/**
 * Pure, side-effect-free translation from an ingenui AST node to a suraido.js Child VNode.
 * Every unknown tag, raw HTML tag, or dangerous attribute is safely ignored/rejected.
 */
function astNodeToSuraidoChild(node: Node, opts: AdapterOptions = {}): Child {
  switch (node.kind) {
    case "text":
      return node.value;
    case "expression": {
      if (node.value === UNSUPPORTED_EXPRESSION) return null;
      if (typeof node.value === "string" || typeof node.value === "number") {
        return String(node.value);
      }
      return null;
    }
    case "variable":
      return null;
    case "pending":
      return renderPendingIndicator(true);
    case "fragment":
      return jsx(Fragment, { children: renderChildren(node.children, opts) });
    case "element":
      return elementToSuraidoChild(node, opts);
  }
}

function elementToSuraidoChild(node: ElementNode, opts: AdapterOptions): Child {
  const children = renderChildren(node.children, opts);
  const streamingClass = node.status === "open" ? "is-streaming" : undefined;

  switch (node.tag) {
    case "Heading": {
      const level = numberProp(node, "level") === 1 ? "h1" : "h2";
      return jsx(level, { class: streamingClass, children });
    }
    case "Subheading":
      return jsx("h3", { class: streamingClass, children });
    case "Lead":
      return jsx(Lead, { class: streamingClass, children });
    case "Paragraph":
      return jsx("p", { class: streamingClass, children });
    case "Aside":
      return jsx(Aside, { class: streamingClass, children });
    case "List": {
      const tag = booleanProp(node, "ordered") ? "ol" : "ul";
      return jsx(tag, { class: streamingClass, children });
    }
    case "Item":
      return jsx("li", { class: streamingClass, children });
    case "Step": {
      const n = numberProp(node, "n");
      return jsx(Step, {
        n: n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined,
        children,
      });
    }
    case "Code": {
      const label = stringProp(node, "label") ?? stringProp(node, "language");
      const rawSize = stringProp(node, "size");
      const size = rawSize === "s" ? "s" : "m";
      return jsx(Code, {
        label,
        size,
        class: streamingClass,
        children: extractPlainText(node.children),
      });
    }
    case "Comparison": {
      const rawRatio = stringProp(node, "ratio");
      const ratio = v.is(GridRatioSchema, rawRatio) ? rawRatio.trim() : undefined;
      const rawAlign = stringProp(node, "align");
      const align =
        rawAlign === "start" ||
        rawAlign === "center" ||
        rawAlign === "end" ||
        rawAlign === "stretch"
          ? rawAlign
          : undefined;
      return jsx(Cols, { ratio, align, class: streamingClass, children });
    }
    case "Column": {
      const heading = stringProp(node, "heading");
      return jsx(Side, { heading, class: streamingClass, children });
    }
    case "Table":
      return renderTable(node, opts);
    case "Row":
    case "Cell":
      return jsx(Fragment, { children });
    case "Stat": {
      const value = renderPropNode(node.props.value, opts) ?? extractPlainText(node.children);
      const label = stringProp(node, "label");
      return jsx(Stat, { value, label, class: streamingClass });
    }
    case "Callout": {
      const tone = stringProp(node, "tone") === "muted" ? "muted" : "accent";
      return jsx("div", {
        class: `genui-callout is-${tone}${streamingClass ? ` ${streamingClass}` : ""}`,
        children,
      });
    }
    case "Quote": {
      const cite = stringProp(node, "cite");
      return jsx("blockquote", {
        class: `genui-quote${streamingClass ? ` ${streamingClass}` : ""}`,
        children: [
          jsx("div", { children }),
          cite ? jsx("footer", { class: "genui-quote-cite", children: `— ${cite}` }) : null,
        ],
      });
    }
    case "Image": {
      const safeSrc = sanitizeHttpsUrl(node.props.src, opts.allowedImageHosts);
      const alt = stringProp(node, "alt") ?? "";
      const caption = stringProp(node, "caption");
      if (!safeSrc) {
        return jsx("div", {
          class: "genui-blocked-media",
          children: `Blocked image URL (${alt || "untrusted origin"})`,
        });
      }
      return jsx(Figure, {
        caption,
        fit: "contain",
        children: jsx("img", {
          src: safeSrc,
          alt,
          loading: "lazy",
          referrerpolicy: "no-referrer",
        }),
      });
    }
    case "Link": {
      const safeHref = sanitizeHttpsUrl(node.props.href);
      if (!safeHref) {
        return jsx("span", { class: "genui-blocked-link", children });
      }
      return jsx("a", {
        href: safeHref,
        target: "_blank",
        rel: "noopener noreferrer",
        children,
      });
    }
    case "Post":
      return renderPost(node, opts, streamingClass);
    default:
      // Any unknown or disallowed element is dropped safely (Spec §7.4).
      return null;
  }
}

/**
 * Which children each element draws as elements (see elementToSuraidoChild): "*" for all of
 * them, or the one tag a table part takes. Every other element — Code, Stat, Image, Post and any
 * tag outside the catalog — draws its children as text or not at all.
 */
const DRAWN_CHILDREN: Readonly<Record<string, string>> = {
  Slide: "*",
  Heading: "*",
  Subheading: "*",
  Lead: "*",
  Paragraph: "*",
  Aside: "*",
  List: "*",
  Item: "*",
  Step: "*",
  Comparison: "*",
  Column: "*",
  Callout: "*",
  Quote: "*",
  Link: "*",
  Table: "Row",
  Row: "Cell",
  Cell: "*",
};

/**
 * The X posts a deck's slides draw, once each, in order. Read from the same parsed tree the deck
 * is drawn from and by the same rules, so a `<Post>` inside `<Code>` (drawn as text) is not one,
 * and a tag still streaming in is not there yet.
 */
export function collectPostRefs(slides: readonly ElementNode[]): PostRef[] {
  const refs = new Map<string, PostRef>();
  const walk = (nodes: readonly Node[], only: string) => {
    for (const node of nodes) {
      if (refs.size >= MAX_POSTS_PER_DECK) return;
      if (node.kind === "fragment") {
        // A table draws only the Row (Cell) elements directly in it; a fragment there is dropped.
        if (only === "*") walk(node.children, only);
      } else if (node.kind === "element" && (only === "*" || node.tag === only)) {
        if (node.tag === "Post") {
          const ref = parsePostUrl(node.props.url);
          if (ref && !refs.has(ref.id)) refs.set(ref.id, ref);
        } else {
          const drawn = DRAWN_CHILDREN[node.tag];
          if (drawn) walk(node.children, drawn);
        }
      }
    }
  };
  walk(slides, "*");
  return [...refs.values()];
}

/**
 * Render a single <Slide> ElementNode into a suraido.js layout section (<Pad>, <Center>, <Cover>, <Divider>).
 */
export function renderSlideNodeToSuraido(
  slideNode: ElementNode | undefined,
  opts: AdapterOptions = {},
): Child {
  if (!slideNode) {
    return jsx(Center, {
      class: "genui-empty-slide",
      children: [
        jsx("h2", { children: "スライドを生成しています…" }),
        jsx("p", { class: "suraido-aside", children: "JSX ストリームの受信を待機中です。" }),
      ],
    });
  }

  const layout = stringProp(slideNode, "layout") ?? "pad";
  const isOpen = slideNode.status === "open";
  const statusClass = isOpen ? "genui-slide-streaming" : "genui-slide-complete";

  if (layout === "cover") {
    let titleChild: Child = "";
    const rest: Child[] = [];
    for (const child of slideNode.children) {
      if (child.kind === "element" && child.tag === "Heading" && titleChild === "") {
        titleChild = renderChildren(child.children, opts);
      } else {
        const rendered = astNodeToSuraidoChild(child, opts);
        if (rendered !== null && rendered !== undefined && rendered !== false) {
          rest.push(rendered);
        }
      }
    }
    return jsx(Cover, {
      title: titleChild || "Presentation",
      class: statusClass,
      children: rest,
    });
  }

  if (layout === "divider") {
    return jsx(Divider, {
      class: statusClass,
      children: renderChildren(slideNode.children, opts),
    });
  }

  if (layout === "center") {
    return jsx(Center, {
      class: statusClass,
      children: renderChildren(slideNode.children, opts),
    });
  }

  return jsx(Pad, {
    class: statusClass,
    children: renderChildren(slideNode.children, opts),
  });
}

export function getSlidePath(slideNode: ElementNode | undefined, index: number): string {
  const raw = slideNode ? stringProp(slideNode, "path") : undefined;
  return v.is(SlidePathSchema, raw) ? raw : `slide-${index + 1}`;
}
