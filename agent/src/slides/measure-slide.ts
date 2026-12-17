import type { ElementNode } from "@ingenui/incremental-jsx-parser/core";
import { render } from "suraido.js";
import type { SlideLayoutIssue } from "../protocol";
import { renderSlideNodeToSuraido, type AdapterOptions } from "./adapter";
import type { PostCard } from "./post";

interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const WHITE: RgbColor = { r: 255, g: 255, b: 255, a: 1 };
const MAX_ISSUES = 12;
const MAX_ISSUES_PER_SLIDE = 4;
const MIN_TEXT_PX = 30;
/**
 * The same kinds of checks as the deck's `slides/tools/measure-deck.mjs` (Puppeteer over the
 * overview), but not the same exemptions on purpose: that tool lets inline code/small through
 * entirely, while generated slides cannot set font sizes, so here every theme-defined small
 * component is held to a lower floor instead of none.
 *
 * suraido.js draws these smaller than body text on purpose (asides, captions, code, table
 * headers, stat labels), so they are held to a lower floor instead of the 30px body rule.
 */
const SMALL_BY_DESIGN =
  ".suraido-aside, .suraido-code, .suraido-stat span, .suraido-matrix thead, figcaption, cite, code, small, sub, sup, .genui-quote-cite, .genui-post-meta, .genui-blocked-media";
const MIN_SMALL_TEXT_PX = 18;

function srgbChannel(linear: number): number {
  const c = Math.max(0, Math.min(1, linear));
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
}

/** OKLab → sRGB (Björn Ottosson's reference matrices). */
function oklabToRgb(l: number, a: number, b: number, alpha: number): RgbColor {
  const lc = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mc = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sc = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    r: srgbChannel(4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc),
    g: srgbChannel(-1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc),
    b: srgbChannel(-0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc),
    a: alpha,
  };
}

/** A component that may be written as a percentage, scaled so 100% equals `full`. */
function num(token: string, full = 1): number {
  return token.endsWith("%") ? (Number.parseFloat(token) / 100) * full : Number(token);
}

/**
 * Parse a computed CSS color. Covers what `getComputedStyle` hands back in practice:
 * `rgb()`/`rgba()`, `color(srgb …)`, and the `oklab()`/`oklch()` that `color-mix(in oklab, …)`
 * computes to (suraido.js tints code, callouts and quotes that way).
 */
export function parseCssColor(raw: string): RgbColor | null {
  const m = raw.trim().match(/^(rgba?|color|oklab|oklch)\(\s*([^)]*)\)$/i);
  if (!m) return null;
  const fn = (m[1] ?? "").toLowerCase();
  const [channels = "", alphaPart] = (m[2] ?? "").split("/");
  // The regex already dropped leading space; trim the trailing space so split leaves no empties.
  let parts = channels.trim().split(/[\s,]+/);
  let alphaToken = alphaPart?.trim();
  if (fn === "color") {
    if (parts.shift()?.toLowerCase() !== "srgb") return null;
  } else if (fn.startsWith("rgb") && alphaToken === undefined && parts.length === 4) {
    alphaToken = parts[3];
    parts = parts.slice(0, 3);
  }
  const [x, y, z] = parts;
  if (parts.length !== 3 || x === undefined || y === undefined || z === undefined) return null;
  const alpha = alphaToken === undefined ? 1 : num(alphaToken);

  let color: RgbColor;
  if (fn === "color") {
    color = { r: num(x) * 255, g: num(y) * 255, b: num(z) * 255, a: alpha };
  } else if (fn === "oklab") {
    color = oklabToRgb(num(x), num(y, 0.4), num(z, 0.4), alpha);
  } else if (fn === "oklch") {
    const [c, h] = [num(y, 0.4), (Number.parseFloat(z) * Math.PI) / 180];
    color = oklabToRgb(num(x), c * Math.cos(h), c * Math.sin(h), alpha);
  } else {
    color = { r: num(x, 255), g: num(y, 255), b: num(z, 255), a: alpha };
  }
  return [color.r, color.g, color.b, color.a].some(Number.isNaN) ? null : color;
}

function blend(fg: RgbColor, bg: RgbColor): RgbColor {
  const mix = (f: number, b: number) => f * fg.a + b * (1 - fg.a);
  return { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a: 1 };
}

function relativeLuminance(c: RgbColor): number {
  const channel = (v: number) => {
    const s = Math.max(0, Math.min(255, v)) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrastRatio(fg: RgbColor, bg: RgbColor): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * What the text actually sits on: translucent layers composited down to the first opaque one.
 * `cache` holds results for one measuring pass, since sibling text shares the same ancestors.
 */
function resolveBackground(
  el: HTMLElement,
  cache: WeakMap<HTMLElement, RgbColor | null>,
): RgbColor | null {
  if (cache.has(el)) return cache.get(el) ?? null;
  const layers: RgbColor[] = [];
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    const style = getComputedStyle(cur);
    if (style.backgroundImage !== "none") return null; // gradients/images: cannot judge
    const color = parseCssColor(style.backgroundColor);
    if (color) {
      layers.push(color); // a fully transparent layer blends away
      if (color.a >= 1) break;
    }
  }
  const resolved = layers.reduceRight<RgbColor>((base, layer) => blend(layer, base), WHITE);
  cache.set(el, resolved);
  return resolved;
}

function hasDirectText(el: HTMLElement): boolean {
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return true;
  }
  return false;
}

/** Check one drawn 1920x1080 `.stage`: clipping, broken images, text size, contrast. */
function measureStage(stage: HTMLElement, slideIndex: number): SlideLayoutIssue[] {
  const backgrounds = new WeakMap<HTMLElement, RgbColor | null>();
  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width <= 0 || stageRect.height <= 0) return [];
  const scale = stage.offsetWidth > 0 ? stage.offsetWidth / stageRect.width : 1;

  const issues: SlideLayoutIssue[] = [];
  const seen = new Set<string>();
  const push = (kind: SlideLayoutIssue["kind"], message: string) => {
    const key = `${kind}:${message}`;
    if (issues.length >= MAX_ISSUES_PER_SLIDE || seen.has(key)) return;
    seen.add(key);
    issues.push({ slideIndex, kind, message: message.slice(0, 300) });
  };
  const describe = (el: HTMLElement) =>
    `<${el.tagName.toLowerCase()}>${hasDirectText(el) ? ` ("${(el.textContent ?? "").trim().slice(0, 28)}")` : ""}`;

  if (stage.scrollHeight > stage.clientHeight + 2) {
    push(
      "clip_bottom",
      `Slide content overflows bottom by ${stage.scrollHeight - stage.clientHeight}px (1920x1080 canvas)`,
    );
  }
  if (stage.scrollWidth > stage.clientWidth + 2) {
    push(
      "clip_right",
      `Slide content overflows right by ${stage.scrollWidth - stage.clientWidth}px (1920x1080 canvas)`,
    );
  }

  for (const el of stage.querySelectorAll<HTMLElement>("*")) {
    if (issues.length >= MAX_ISSUES_PER_SLIDE) break;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      continue;
    }

    if (el instanceof HTMLImageElement && el.complete && el.naturalWidth === 0) {
      push("broken_image", `Image failed to load: ${el.getAttribute("src") ?? "(no src)"}`);
      continue;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const bottomOver = Math.round((rect.bottom - stageRect.bottom) * scale);
      if (bottomOver > 2)
        push("clip_bottom", `${describe(el)} clips past bottom edge by ${bottomOver}px`);
      const rightOver = Math.round((rect.right - stageRect.right) * scale);
      if (rightOver > 2)
        push("clip_right", `${describe(el)} clips past right edge by ${rightOver}px`);
    }

    if (!hasDirectText(el)) continue;
    const fontSize = Number.parseFloat(style.fontSize);
    const floor = el.closest(SMALL_BY_DESIGN) ? MIN_SMALL_TEXT_PX : MIN_TEXT_PX;
    if (fontSize < floor) {
      push("small_text", `${describe(el)} font-size ${Math.round(fontSize)}px < ${floor}px`);
    }

    const fg = parseCssColor(style.color);
    const bg = fg ? resolveBackground(el, backgrounds) : null;
    if (fg && bg) {
      const ratio = contrastRatio(blend(fg, bg), bg);
      const minRatio = fontSize >= 48 ? 3 : 4.5; // WCAG large text
      if (ratio < minRatio) {
        push("low_contrast", `${describe(el)} contrast ${ratio.toFixed(2)}:1 < ${minRatio}:1`);
      }
    }
  }
  return issues;
}

/**
 * Measures EVERY slide, not just the one on screen: each slide is drawn at full size into its
 * own hidden `.stage` (all reveals shown), the way suraido.js's overview draws them. The overview
 * itself cannot be used, since opening it would take over the viewer's screen. Slides are redrawn
 * and re-measured only when their AST node changed, and the work is debounced while JSX streams.
 */
export function createDeckMeasurer(
  onIssues: (issues: SlideLayoutIssue[]) => void,
  options: AdapterOptions = {},
): {
  update(slides: readonly ElementNode[]): void;
  /** The X post cards the deck now shows: every slide is drawn and measured again with them. */
  setPosts(posts: readonly PostCard[]): void;
  destroy(): void;
} {
  const opts: AdapterOptions = { ...options };
  const host = document.createElement("div");
  host.className = "genui-measure";
  host.setAttribute("aria-hidden", "true");
  document.body.appendChild(host);

  /** Per slide: what is drawn (null = draw again), and its issues once measured (null = measure). */
  const drawn: {
    node: ElementNode | null;
    stage: HTMLElement;
    issues: SlideLayoutIssue[] | null;
  }[] = [];
  let pending: readonly ElementNode[] = [];
  let lastReported = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  const redraw = () => {
    pending.forEach((node, i) => {
      const slot = drawn[i];
      if (slot?.node === node) return;
      let stage = slot?.stage;
      if (!stage) {
        stage = document.createElement("div");
        stage.className = "stage";
        stage.style.cssText = "width: 1920px; height: 1080px";
        host.appendChild(stage);
      }
      render(renderSlideNodeToSuraido(node, opts), stage);
      drawn[i] = { node, stage, issues: null };
    });
    for (const extra of drawn.splice(pending.length)) extra.stage.remove();
  };

  const run = () => {
    timer = null;
    redraw();
    // Let layout and web fonts settle for a frame before reading geometry.
    requestAnimationFrame(() => {
      const issues: SlideLayoutIssue[] = [];
      for (const [i, slot] of drawn.entries()) {
        slot.issues ??= measureStage(slot.stage, i);
        issues.push(...slot.issues);
      }
      const report = issues.slice(0, MAX_ISSUES);
      const key = JSON.stringify(report);
      if (key === lastReported) return;
      lastReported = key;
      onIssues(report);
    });
  };
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(run, 250);
  };
  // An image finishing (or failing) changes its slide's layout without changing the AST.
  const onMediaSettled = (event: Event) => {
    const slot = drawn.find(
      ({ stage }) => event.target instanceof Node && stage.contains(event.target),
    );
    if (slot) slot.issues = null;
    schedule();
  };
  host.addEventListener("load", onMediaSettled, true);
  host.addEventListener("error", onMediaSettled, true);

  return {
    update(slides) {
      if (slides === pending) return;
      pending = slides;
      schedule();
    },
    setPosts(posts) {
      opts.posts = new Map(posts.map((post) => [post.id, post]));
      for (const slot of drawn) slot.node = null;
      schedule();
    },
    destroy() {
      if (timer !== null) clearTimeout(timer);
      host.remove();
    },
  };
}
